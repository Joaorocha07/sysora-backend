import { Request, Response, Router } from 'express';
import { Role, ServiceKind } from '@prisma/client';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { HttpError } from '../../lib/httpError';
import { prisma } from '../../lib/prisma';
import { authenticate, companyOf, requireCompany, requireRole } from '../../middlewares/auth.middleware';
import { requireActiveSubscription } from '../../middlewares/subscription.middleware';
import { validate } from '../../middlewares/validate.middleware';
import { improveDescription } from './services.ai';
import { activeClientsByService } from '../clientSubscriptions/clientSubscriptions.service';
import { payServiceBill, renewServiceBill, serviceBillsOfMonth, syncServiceBill, unpayServiceBill } from '../finance/finance.service';
import { toIsoDate } from '../../lib/time';

// Catálogo da empresa: serviços com horário (o bot oferece os ativos para
// agendar, na ordem de `position`) e produtos de pronta entrega (sem duração:
// aparecem no catálogo do bot, entram junto num agendamento ou a equipe vende
// pela conversa).

const serviceSchema = z.object({
  kind: z.nativeEnum(ServiceKind).optional(),
  name: z.string().trim().min(1, 'Informe o nome.').max(60, 'Nome muito longo.'),
  description: z.string().trim().max(300).nullish(),
  // Produto: ignorado (fica 0). Serviço: mínimo de 5 minutos (conferido em withDuration).
  durationMinutes: z.number().int().min(0).max(600, 'Duração máxima de 10 horas.').optional(),
  priceCents: z.number().int().min(0, 'Preço inválido.').max(100_000_000),
  // Custo mensal da conta (só produto). Vazio/0 = sem custo.
  costCents: z.number().int().min(0, 'Custo inválido.').max(100_000_000).optional(),
  active: z.boolean().optional(),
  position: z.number().int().min(0).optional(),
  // Produto que é conta de acesso (códigos por e-mail). Vazio = produto comum.
  accessEmail: z.string().trim().toLowerCase().email('E-mail de acesso inválido.').nullish().or(z.literal('')),
  // Grupo do produto (cadastro em /services/groups, ex.: "ChatGPT"): junta
  // contas do mesmo produto nas assinaturas. Nulo = sem grupo.
  productGroupId: z.string().uuid('Grupo inválido.').nullish().or(z.literal('')),
  // Vencimento do custo da conta (AAAA-MM-DD; vence todo mês nesse dia). Vira
  // a conta a pagar no Financeiro. Nulo = sem vencimento. Não é coluna do serviço.
  billDueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data de vencimento inválida.').nullish(),
});
const monthSchema = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mês inválido.').optional() });
const currentMonth = () => toIsoDate(new Date()).slice(0, 7);

// O grupo escolhido precisa ser da empresa.
async function checkGroup(companyId: string, body: { productGroupId?: string | null }) {
  if (!body.productGroupId) return;
  const group = await prisma.productGroup.findFirst({ where: { id: body.productGroupId, companyId }, select: { id: true } });
  if (!group) throw HttpError.notFound('Grupo não encontrado.');
}

// Produto não ocupa horário; serviço precisa de uma duração de verdade.
function withDuration<T extends { kind?: ServiceKind; durationMinutes?: number }>(body: T, current?: { kind: ServiceKind; durationMinutes: number }) {
  const kind = body.kind ?? current?.kind ?? ServiceKind.SERVICE;
  const accessEmail = (body as { accessEmail?: string | null }).accessEmail;
  const access = accessEmail === undefined ? {} : { accessEmail: kind === ServiceKind.PRODUCT && accessEmail ? accessEmail : null };
  // Custo de conta é só de produto; serviço sempre fica sem custo.
  const rawCost = (body as { costCents?: number }).costCents;
  const cost = rawCost === undefined ? {} : { costCents: kind === ServiceKind.PRODUCT ? rawCost : 0 };
  const rawGroup = (body as { productGroupId?: string | null }).productGroupId;
  const group = rawGroup === undefined ? {} : { productGroupId: kind === ServiceKind.PRODUCT && rawGroup ? rawGroup : null };
  if (kind === ServiceKind.PRODUCT) return { ...body, ...access, ...cost, ...group, kind, durationMinutes: 0 };
  const duration = body.durationMinutes ?? current?.durationMinutes ?? 0;
  if (duration < 5) throw HttpError.badRequest('Informe a duração do serviço (mínimo de 5 minutos).');
  return { ...body, ...access, ...cost, ...group, kind, durationMinutes: duration };
}

export const servicesRouter = Router();

servicesRouter.use(authenticate, requireCompany, requireActiveSubscription);

servicesRouter.get('/', asyncHandler(async (req: Request, res: Response) => {
  const services = await prisma.service.findMany({
    where: { companyId: companyOf(req) },
    orderBy: [{ position: 'asc' }, { name: 'asc' }],
    include: { _count: { select: { appointments: true } }, group: { select: { id: true, name: true } }, bill: { select: { id: true, dueDate: true } } },
  });
  return res.json({ services });
}));

// ---------- Grupos de produto ----------
// Cadastro dos grupos (ex.: "ChatGPT") que juntam contas do mesmo produto nas
// assinaturas. Escolhidos num select no formulário do produto.

const groupSchema = z.object({ name: z.string().trim().min(1, 'Informe o nome do grupo.').max(60, 'Nome muito longo.') });

async function checkGroupName(companyId: string, name: string, exceptId?: string) {
  const duplicate = await prisma.productGroup.findFirst({
    where: { companyId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
  });
  if (duplicate) throw HttpError.conflict('Já existe um grupo com esse nome.');
}

servicesRouter.get('/groups', asyncHandler(async (req: Request, res: Response) => {
  const groups = await prisma.productGroup.findMany({
    where: { companyId: companyOf(req) },
    orderBy: { name: 'asc' },
    include: { _count: { select: { services: true } } },
  });
  return res.json({ groups });
}));

servicesRouter.post('/groups', requireRole(Role.ADMIN), validate(groupSchema), asyncHandler(async (req: Request, res: Response) => {
  const companyId = companyOf(req);
  await checkGroupName(companyId, req.body.name);
  const group = await prisma.productGroup.create({ data: { companyId, name: req.body.name } });
  return res.status(201).json({ group });
}));

servicesRouter.patch('/groups/:id', requireRole(Role.ADMIN), validate(groupSchema), asyncHandler(async (req: Request, res: Response) => {
  const companyId = companyOf(req);
  const existing = await prisma.productGroup.findFirst({ where: { id: req.params.id, companyId } });
  if (!existing) throw HttpError.notFound('Grupo não encontrado.');
  await checkGroupName(companyId, req.body.name, existing.id);
  const group = await prisma.productGroup.update({ where: { id: existing.id }, data: { name: req.body.name } });
  return res.json({ group });
}));

// Os produtos do grupo ficam sem grupo (onDelete: SetNull).
servicesRouter.delete('/groups/:id', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  const existing = await prisma.productGroup.findFirst({ where: { id: req.params.id, companyId: companyOf(req) } });
  if (!existing) throw HttpError.notFound('Grupo não encontrado.');
  await prisma.productGroup.delete({ where: { id: existing.id } });
  return res.status(204).send();
}));

// Lucro das contas de acesso (produtos): quantas pessoas em dia em cada conta,
// receita (pessoas × preço de venda), custo (só cobrado se há ao menos uma
// pessoa — conta vazia não gera custo) e lucro. Usado no catálogo.
servicesRouter.get('/accounts-report', asyncHandler(async (req: Request, res: Response) => {
  const companyId = companyOf(req);
  const [products, activeByService] = await Promise.all([
    prisma.service.findMany({
      where: { companyId, kind: ServiceKind.PRODUCT },
      orderBy: [{ position: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, priceCents: true, costCents: true, active: true, accessEmail: true },
    }),
    activeClientsByService(companyId),
  ]);
  const month = currentMonth();
  const bills = await serviceBillsOfMonth(companyId, month);
  const accounts = products.map((p) => {
    const activeClients = activeByService.get(p.id) ?? 0;
    const revenueCents = activeClients * p.priceCents;
    // Conta sem ninguém logado não é cobrada.
    const costCents = activeClients > 0 ? p.costCents : 0;
    return {
      id: p.id, name: p.name, accessEmail: p.accessEmail, active: p.active,
      priceCents: p.priceCents, unitCostCents: p.costCents,
      activeClients, revenueCents, costCents, profitCents: revenueCents - costCents,
      // Vencimento do custo no mês atual e se já foi pago (nulo: sem vencimento).
      bill: bills.get(p.id) ?? null,
    };
  });
  const totals = accounts.reduce(
    (acc, a) => ({
      activeClients: acc.activeClients + a.activeClients,
      // Contas com ao menos uma pessoa logada (as que de fato geram custo).
      activeAccounts: acc.activeAccounts + (a.activeClients > 0 ? 1 : 0),
      revenueCents: acc.revenueCents + a.revenueCents,
      costCents: acc.costCents + a.costCents,
      profitCents: acc.profitCents + a.profitCents,
    }),
    { activeClients: 0, activeAccounts: 0, revenueCents: 0, costCents: 0, profitCents: 0 },
  );
  return res.json({ accounts, totals: { ...totals, accounts: accounts.length } });
}));

// "Melhorar com IA" no formulário do serviço (ainda não salvo): devolve o texto sugerido.
const improveSchema = z.object({
  kind: z.nativeEnum(ServiceKind).optional(),
  name: z.string().trim().min(1, 'Informe o nome antes de usar a IA.').max(60),
  description: z.string().trim().max(300).nullish(),
  priceCents: z.number().int().min(0).max(100_000_000).optional(),
  durationMinutes: z.number().int().min(0).max(600).optional(),
});

servicesRouter.post('/improve-description', requireRole(Role.ADMIN), validate(improveSchema), asyncHandler(async (req: Request, res: Response) => {
  return res.json({ description: await improveDescription(companyOf(req), req.body) });
}));

servicesRouter.post('/', requireRole(Role.ADMIN), validate(serviceSchema), asyncHandler(async (req: Request, res: Response) => {
  const companyId = companyOf(req);
  const { billDueDate, ...body } = req.body;
  req.body = body;
  const duplicate = await prisma.service.findFirst({ where: { companyId, name: { equals: req.body.name, mode: 'insensitive' } } });
  if (duplicate) throw HttpError.conflict('Já existe um serviço com esse nome.');
  await checkGroup(companyId, req.body);
  const last = await prisma.service.aggregate({ where: { companyId }, _max: { position: true } });
  const service = await prisma.service.create({
    data: { ...withDuration(req.body), companyId, position: req.body.position ?? (last._max.position ?? -1) + 1 },
  });
  await syncServiceBill(companyId, service, billDueDate);
  return res.status(201).json({ service });
}));

servicesRouter.patch('/:id', requireRole(Role.ADMIN), validate(serviceSchema.partial()), asyncHandler(async (req: Request, res: Response) => {
  const companyId = companyOf(req);
  const existing = await prisma.service.findFirst({ where: { id: req.params.id, companyId } });
  if (!existing) throw HttpError.notFound('Serviço não encontrado.');
  const { billDueDate, ...body } = req.body;
  req.body = body;
  if (req.body.name) {
    const duplicate = await prisma.service.findFirst({
      where: { companyId, id: { not: existing.id }, name: { equals: req.body.name, mode: 'insensitive' } },
    });
    if (duplicate) throw HttpError.conflict('Já existe um serviço com esse nome.');
  }
  await checkGroup(companyId, req.body);
  const service = await prisma.service.update({ where: { id: existing.id }, data: withDuration(req.body, existing) });
  await syncServiceBill(companyId, service, billDueDate);
  return res.json({ service });
}));

// "Pago" da conta de acesso no mês (padrão: o atual): registra o custo nos
// gastos do Financeiro. DELETE desfaz.
servicesRouter.post('/:id/pay', requireRole(Role.ADMIN), validate(monthSchema), asyncHandler(async (req: Request, res: Response) => {
  return res.status(201).json({ expense: await payServiceBill(companyOf(req), req.params.id, req.body.month ?? currentMonth()) });
}));

// "Renovar" a conta de acesso: registra o pagamento de hoje nos gastos.
servicesRouter.post('/:id/renew', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  return res.status(201).json(await renewServiceBill(companyOf(req), req.params.id));
}));

servicesRouter.delete('/:id/pay', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  const month = monthSchema.parse({ month: req.query.month || undefined }).month ?? currentMonth();
  await unpayServiceBill(companyOf(req), req.params.id, month);
  return res.status(204).send();
}));

// Agendamentos antigos mantêm nome, duração e preço (AppointmentItem).
servicesRouter.delete('/:id', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  const existing = await prisma.service.findFirst({ where: { id: req.params.id, companyId: companyOf(req) } });
  if (!existing) throw HttpError.notFound('Serviço não encontrado.');
  await prisma.service.delete({ where: { id: existing.id } });
  return res.status(204).send();
}));

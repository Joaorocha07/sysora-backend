import { NextFunction, Request, Response, Router } from 'express';
import { Role } from '@prisma/client';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { HttpError } from '../../lib/httpError';
import { authenticate, companyOf, requireCompany, requireRole } from '../../middlewares/auth.middleware';
import { requireActiveSubscription } from '../../middlewares/subscription.middleware';
import { validate } from '../../middlewares/validate.middleware';
import { isEnabled } from '../clientSubscriptions/clientSubscriptions.service';
import * as service from './finance.service';

// Financeiro: lucro do período, gastos e contas a pagar. Só para empresas com
// as assinaturas liberadas pelo admin master (ex.: Hype) e só administradores.

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida.');
const isoMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mês inválido.');
const cents = z.number().int().min(0, 'Valor inválido.').max(1_000_000_000);
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);

const billSchema = z.object({
  name: z.string().trim().min(1, 'Informe o nome da conta.').max(80),
  amountCents: cents,
  dueDate: isoDay,
  recurring: z.boolean().default(true),
  category: text(40),
  notes: text(500),
});
const expenseSchema = z.object({
  description: z.string().trim().min(1, 'Informe a descrição.').max(120),
  amountCents: cents.min(1, 'Informe o valor.'),
  date: isoDay,
  category: text(40),
  notes: text(500),
});
const paySchema = z.object({ month: isoMonth, date: isoDay.optional(), amountCents: cents.optional() });

export const financeRouter = Router();

// Quem entra: administradores (visão completa) e sócios (res.locals.partner):
// o sócio só consulta o resumo a partir da data de entrada dele.
financeRouter.use(authenticate, requireCompany, requireActiveSubscription);
financeRouter.use(asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  if (!(await isEnabled(companyOf(req)))) throw HttpError.forbidden('O financeiro não está liberado para esta empresa.');
  const partner = req.auth!.isSuperAdmin ? null : await service.partnerOf(companyOf(req), req.auth!.userId);
  if (!partner && req.auth!.role !== Role.ADMIN) throw HttpError.forbidden('Esta ação exige um perfil com mais permissões.');
  res.locals.partner = partner;
  next();
}));

const ownerOnly = (_req: Request, res: Response, next: NextFunction) => {
  if (res.locals.partner) return next(HttpError.forbidden('O sócio só consulta o resumo do financeiro.'));
  next();
};

// Quem está vendo: dono (partner nulo) ou sócio.
financeRouter.get('/me', (_req: Request, res: Response) => res.json({ partner: res.locals.partner }));

financeRouter.get('/summary', asyncHandler(async (req: Request, res: Response) => {
  const from = isoDay.safeParse(req.query.from);
  const to = isoDay.safeParse(req.query.to);
  if (!from.success || !to.success) throw HttpError.badRequest('Informe o período (from e to = AAAA-MM-DD).');
  return res.json(await service.summary(companyOf(req), from.data, to.data, res.locals.partner));
}));

financeRouter.use(ownerOnly, requireRole(Role.ADMIN));

// ----- Sócios (só o dono) -----
const partnerSchema = z.object({ since: isoDay, sharePct: z.number().int().min(1, 'Informe a parte do sócio.').max(100) });

financeRouter.get('/partners', asyncHandler(async (req: Request, res: Response) => {
  return res.json({ partners: await service.listPartners(companyOf(req)) });
}));

financeRouter.put('/partners/:membershipId', validate(partnerSchema), asyncHandler(async (req: Request, res: Response) => {
  return res.json({ partner: await service.setPartner(companyOf(req), req.params.membershipId, req.body) });
}));

financeRouter.delete('/partners/:membershipId', asyncHandler(async (req: Request, res: Response) => {
  await service.removePartner(companyOf(req), req.params.membershipId);
  return res.status(204).send();
}));

// ----- Contas a pagar -----
financeRouter.get('/bills', asyncHandler(async (req: Request, res: Response) => {
  const month = isoMonth.safeParse(req.query.month);
  if (!month.success) throw HttpError.badRequest('Informe o mês (month=AAAA-MM).');
  return res.json(await service.billsOfMonth(companyOf(req), month.data));
}));

financeRouter.post('/bills', validate(billSchema), asyncHandler(async (req: Request, res: Response) => {
  return res.status(201).json({ bill: await service.createBill(companyOf(req), req.body) });
}));

financeRouter.patch('/bills/:id', validate(billSchema.partial()), asyncHandler(async (req: Request, res: Response) => {
  return res.json({ bill: await service.updateBill(companyOf(req), req.params.id, req.body) });
}));

financeRouter.delete('/bills/:id', asyncHandler(async (req: Request, res: Response) => {
  await service.removeBill(companyOf(req), req.params.id);
  return res.status(204).send();
}));

// Marca como paga no mês: já registra o gasto.
financeRouter.post('/bills/:id/pay', validate(paySchema), asyncHandler(async (req: Request, res: Response) => {
  return res.status(201).json({ expense: await service.payBill(companyOf(req), req.params.id, req.body) });
}));

financeRouter.delete('/bills/:id/pay', asyncHandler(async (req: Request, res: Response) => {
  const month = isoMonth.safeParse(req.query.month);
  if (!month.success) throw HttpError.badRequest('Informe o mês (month=AAAA-MM).');
  await service.unpayBill(companyOf(req), req.params.id, month.data);
  return res.status(204).send();
}));

// ----- Gastos avulsos -----
financeRouter.post('/expenses', validate(expenseSchema), asyncHandler(async (req: Request, res: Response) => {
  return res.status(201).json({ expense: await service.createExpense(companyOf(req), req.body) });
}));

financeRouter.patch('/expenses/:id', validate(expenseSchema.partial()), asyncHandler(async (req: Request, res: Response) => {
  return res.json({ expense: await service.updateExpense(companyOf(req), req.params.id, req.body) });
}));

financeRouter.delete('/expenses/:id', asyncHandler(async (req: Request, res: Response) => {
  await service.removeExpense(companyOf(req), req.params.id);
  return res.status(204).send();
}));

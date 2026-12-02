import { randomUUID } from 'crypto';
import { Prisma, Service, Source } from '@prisma/client';
import { HttpError } from '../../lib/httpError';
import { prisma } from '../../lib/prisma';
import { pad, toIsoDate } from '../../lib/time';

// Assinaturas dos clientes: a empresa vende um produto por mês e registra a
// data da compra e o vencimento. Cada registro é um período pago de uma CONTA
// (linha, lineId): a compra e as renovações da mesma conta têm o mesmo
// lineId. Numa venda de várias contas de uma vez (ex.: Gold, Diamond e
// Silver), cada conta é uma linha. Renovar cria um período novo que começa no
// vencimento anterior (se ainda não venceu) ou hoje. O bot registra sozinho a
// venda das contas de acesso (emailCodes.service.ts). Recurso liberado por
// empresa pelo admin master (clientSubscriptionsEnabled).

// Uma conta da venda. Sem serviceId = venda avulsa, só pelo nome.
export type SaleItem = { serviceId?: string | null; name?: string; priceCents?: number };
export type SubscriptionInput = {
  clientId: string;
  serviceId?: string | null;
  name?: string;
  priceCents?: number;
  // Venda de várias contas de uma vez (mesmas datas). Sem items, vale
  // serviceId/name/priceCents (uma conta só).
  items?: SaleItem[];
  startDate: string;
  dueDate?: string;
  months?: number;
  notes?: string | null;
};
// serviceId: renovar em outra conta (ex.: a antiga caiu).
export type RenewInput = { startDate?: string; months?: number; priceCents?: number; serviceId?: string; notes?: string | null };
export type RenewBatchInput = {
  items: { id: string; serviceId?: string; priceCents?: number }[];
  startDate?: string; months?: number; notes?: string | null;
};
export type UpdateInput = Partial<Pick<SubscriptionInput, 'serviceId' | 'name' | 'priceCents' | 'startDate' | 'dueDate' | 'notes'>>;

type Db = Prisma.TransactionClient | typeof prisma;

const include = {
  client: { select: { id: true, name: true, phone: true } },
  service: { select: { id: true, name: true, accessEmail: true, productGroupId: true, group: { select: { id: true, name: true } } } },
} as const;

// Produto de um período: o grupo do produto (contas diferentes do mesmo
// produto, ex.: ChatGPT Gold e ChatGPT Diamond), senão o produto, senão o
// nome (venda avulsa).
type Keyed = { serviceId: string | null; name: string; service: { productGroupId: string | null } | null };
export function productKey(row: Keyed): string {
  const group = row.service?.productGroupId;
  if (group) return `group:${group}`;
  return row.serviceId ?? `name:${row.name.trim().toLowerCase()}`;
}

// Conta (linha) de um período. Registros antigos, sem lineId: uma linha só
// por cliente + produto/grupo (como era antes das vendas de várias contas).
type Lined = Keyed & { lineId: string | null };
export function lineKey(row: Lined): string {
  return row.lineId ?? `legacy:${productKey(row)}`;
}

// Período atual de cada conta (o não cancelado com o maior vencimento; sem
// nenhum, o último cancelado) e quantos períodos ela tem. `rows` vem do
// mais novo ao mais antigo.
function currentByLine<T extends Lined & { clientId: string; canceledAt: Date | null }>(rows: T[]) {
  const sorted = [...rows].sort((a, b) => Number(Boolean(a.canceledAt)) - Number(Boolean(b.canceledAt)));
  const byLine = new Map<string, T & { periods: number }>();
  for (const row of sorted) {
    const key = `${row.clientId}::${lineKey(row)}`;
    const current = byLine.get(key);
    if (current) current.periods += 1;
    else byLine.set(key, { ...row, periods: 1 });
  }
  return [...byLine.values()];
}

async function clientLines(db: Db, companyId: string, clientId: string) {
  const rows = await db.clientSubscription.findMany({
    where: { companyId, clientId },
    orderBy: [{ dueDate: 'desc' }, { createdAt: 'desc' }],
    include: { service: { select: { productGroupId: true } } },
  });
  return currentByLine(rows);
}

// Conta que o cliente já tinha nesse produto/grupo e que terminou até a data
// da compra (ou foi cancelada): a compra nova continua ela — é renovação,
// mesmo que em outra conta do grupo. Sem nenhuma livre, é uma conta nova.
// `used`: contas já continuadas nesta mesma venda (uma por conta vendida).
function continueLine(lines: Awaited<ReturnType<typeof clientLines>>, key: string, startDate: string, used: Set<string>): string | null | undefined {
  const candidates = lines
    .filter((l) => productKey(l) === key && !used.has(lineKey(l)) && (l.canceledAt || l.dueDate <= startDate))
    .sort((a, b) => b.dueDate.localeCompare(a.dueDate));
  const line = candidates[0];
  if (!line) return undefined;
  used.add(lineKey(line));
  return line.lineId;
}

export async function isEnabled(companyId: string): Promise<boolean> {
  const settings = await prisma.companySettings.findUnique({ where: { companyId }, select: { clientSubscriptionsEnabled: true } });
  return Boolean(settings?.clientSubscriptionsEnabled);
}

// Mesmo dia `months` meses depois; sem esse dia no mês, o último dia
// (31/01 + 1 mês = 28/02).
export function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const target = new Date(y, m - 1 + months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(Math.min(d, lastDay))}`;
}

async function requireClient(companyId: string, clientId: string) {
  const client = await prisma.client.findFirst({ where: { id: clientId, companyId }, select: { id: true } });
  if (!client) throw HttpError.notFound('Cliente não encontrado.');
}

async function requireSubscription(companyId: string, id: string) {
  const subscription = await prisma.clientSubscription.findFirst({ where: { id, companyId } });
  if (!subscription) throw HttpError.notFound('Assinatura não encontrada.');
  return subscription;
}

function checkDates(startDate: string, dueDate: string) {
  if (dueDate <= startDate) throw HttpError.badRequest('O vencimento precisa ser depois da data da compra.');
}

// Período atual de cada conta de cada cliente, com quantos períodos ela tem.
// A tela junta as contas do mesmo cliente + produto com as mesmas datas numa
// venda só.
export async function listCurrent(companyId: string) {
  const rows = await prisma.clientSubscription.findMany({
    where: { companyId },
    orderBy: [{ dueDate: 'desc' }, { createdAt: 'desc' }],
    include,
  });
  return currentByLine(rows);
}

// Pagamentos (compras e renovações) com data da compra a partir de `from`,
// de todos os clientes. Usado no painel: vendas do mês e dos últimos dias.
export async function listPeriodsSince(companyId: string, from: string) {
  return prisma.clientSubscription.findMany({
    where: { companyId, startDate: { gte: from } },
    orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
    include,
  });
}

// Todos os períodos de um cliente (inclusive os cancelados), do mais novo ao mais antigo.
export async function listForClient(companyId: string, clientId: string) {
  await requireClient(companyId, clientId);
  return prisma.clientSubscription.findMany({ where: { companyId, clientId }, orderBy: [{ dueDate: 'desc' }, { createdAt: 'desc' }], include });
}

// Grava vários registros de uma vez: tudo numa transação em lote (um envio
// só ao banco — o banco é remoto e cada ida e volta custa caro; uma
// transação interativa com uma consulta por conta estourava os 5 s do
// Prisma). Depois lê os criados, na ordem pedida, com os dados da tela.
async function writeAndRead(ops: Prisma.PrismaPromise<unknown>[], ids: string[]) {
  await prisma.$transaction(ops);
  const rows = await prisma.clientSubscription.findMany({ where: { id: { in: ids } }, include });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)!);
}

// Venda de uma ou várias contas, todas com a mesma data da compra e o mesmo
// vencimento. Cada conta continua uma conta antiga do cliente no mesmo
// produto/grupo que já terminou (renovação) ou vira uma conta nova.
export async function create(companyId: string, input: SubscriptionInput, source: Source = Source.STAFF) {
  const items: SaleItem[] = input.items?.length ? input.items : [{ serviceId: input.serviceId, name: input.name, priceCents: input.priceCents }];
  const dueDate = input.dueDate ?? addMonths(input.startDate, input.months ?? 1);
  checkDates(input.startDate, dueDate);
  const notes = input.notes?.trim() || null;

  // Leituras de uma vez só (em paralelo), fora da transação.
  const serviceIds = [...new Set(items.map((i) => i.serviceId).filter((id): id is string => Boolean(id)))];
  const [, products, lines] = await Promise.all([
    requireClient(companyId, input.clientId),
    serviceIds.length ? prisma.service.findMany({ where: { id: { in: serviceIds }, companyId } }) : Promise.resolve([] as Service[]),
    clientLines(prisma, companyId, input.clientId),
  ]);
  const productById = new Map(products.map((p) => [p.id, p]));

  const used = new Set<string>();
  const data = items.map((item) => {
    const product = item.serviceId ? productById.get(item.serviceId) : null;
    if (item.serviceId && !product) throw HttpError.notFound('Produto não encontrado.');
    const name = item.name?.trim() || product?.name;
    if (!name) throw HttpError.badRequest('Escolha o produto ou informe o nome da assinatura.');
    const key = productKey({ serviceId: product?.id ?? null, name, service: product ? { productGroupId: product.productGroupId } : null });
    const previous = continueLine(lines, key, input.startDate, used);
    return {
      id: randomUUID(),
      companyId,
      clientId: input.clientId,
      serviceId: product?.id ?? null,
      // undefined = conta nova; null = continua um registro antigo (sem lineId).
      lineId: previous === undefined ? randomUUID() : previous,
      name,
      priceCents: item.priceCents ?? product?.priceCents ?? 0,
      startDate: input.startDate,
      dueDate,
      source,
      notes,
    };
  });
  return writeAndRead(data.map((d) => prisma.clientSubscription.create({ data: d })), data.map((d) => d.id));
}

// Novo período pago de cada conta. Renovou antes de vencer: o período novo
// começa no vencimento atual (o cliente não perde dias). Com serviceId,
// renova em outra conta (a linha continua a mesma). Registros antigos (sem
// lineId) ganham um lineId aqui, junto com os outros períodos da mesma conta:
// assim ela segue a mesma mesmo se renovar num produto de outro grupo.
// Tudo ou nada.
export async function renewBatch(companyId: string, input: RenewBatchInput, now = new Date()) {
  const ids = input.items.map((i) => i.id);
  if (new Set(ids).size !== ids.length) throw HttpError.badRequest('Conta repetida na renovação.');
  const serviceIds = [...new Set(input.items.map((i) => i.serviceId).filter((id): id is string => Boolean(id)))];
  const [previousRows, products] = await Promise.all([
    prisma.clientSubscription.findMany({ where: { id: { in: ids }, companyId }, include: { service: { select: { productGroupId: true } } } }),
    serviceIds.length ? prisma.service.findMany({ where: { id: { in: serviceIds }, companyId } }) : Promise.resolve([] as Service[]),
  ]);
  if (previousRows.length !== ids.length) throw HttpError.notFound('Assinatura não encontrada.');
  if (products.length !== serviceIds.length) throw HttpError.notFound('Produto não encontrado.');
  const previousById = new Map(previousRows.map((r) => [r.id, r]));
  const productById = new Map(products.map((p) => [p.id, p]));

  // Contas antigas (sem lineId): lê os registros sem lineId dos clientes
  // envolvidos para dar a cada conta um lineId só.
  const legacyClients = [...new Set(previousRows.filter((r) => !r.lineId).map((r) => r.clientId))];
  const legacyRows = legacyClients.length
    ? await prisma.clientSubscription.findMany({
      where: { companyId, clientId: { in: legacyClients }, lineId: null },
      include: { service: { select: { productGroupId: true } } },
    })
    : [];
  const newLineIds = new Map<string, string>(); // clientId::lineKey -> lineId novo
  const ops: Prisma.PrismaPromise<unknown>[] = [];
  const lineIdOf = (row: (typeof previousRows)[number]) => {
    if (row.lineId) return row.lineId;
    const key = `${row.clientId}::${lineKey(row)}`;
    let lineId = newLineIds.get(key);
    if (!lineId) {
      lineId = randomUUID();
      newLineIds.set(key, lineId);
      const legacyIds = legacyRows.filter((r) => r.clientId === row.clientId && lineKey(r) === lineKey(row)).map((r) => r.id);
      ops.push(prisma.clientSubscription.updateMany({ where: { id: { in: legacyIds } }, data: { lineId } }));
    }
    return lineId;
  };

  const startDate = input.startDate ?? toIsoDate(now);
  const data = input.items.map((item) => {
    const previous = previousById.get(item.id)!;
    const product = item.serviceId ? productById.get(item.serviceId)! : null;
    const base = previous.canceledAt || previous.dueDate < startDate ? startDate : previous.dueDate;
    return {
      id: randomUUID(),
      companyId,
      clientId: previous.clientId,
      lineId: lineIdOf(previous),
      serviceId: product?.id ?? previous.serviceId,
      name: product?.name ?? previous.name,
      priceCents: item.priceCents ?? product?.priceCents ?? previous.priceCents,
      startDate,
      dueDate: addMonths(base, input.months ?? 1),
      source: Source.STAFF,
      notes: input.notes?.trim() || null,
    };
  });
  for (const d of data) ops.push(prisma.clientSubscription.create({ data: d }));
  return writeAndRead(ops, data.map((d) => d.id));
}

// Renovação de uma conta só (mesma regra da renovação em lote).
export async function renew(companyId: string, id: string, input: RenewInput, now = new Date()) {
  const [renewed] = await renewBatch(companyId, {
    items: [{ id, serviceId: input.serviceId, priceCents: input.priceCents }],
    startDate: input.startDate, months: input.months, notes: input.notes,
  }, now);
  return renewed;
}

export async function update(companyId: string, id: string, input: UpdateInput) {
  const existing = await requireSubscription(companyId, id);
  const data: Prisma.ClientSubscriptionUpdateInput = {};
  // Trocar o produto: valida que é da empresa e, quando o nome/preço não vêm
  // no mesmo pedido, puxa do produto (o caso comum de "troquei de conta").
  if (input.serviceId !== undefined) {
    if (input.serviceId) {
      const product = await prisma.service.findFirst({ where: { id: input.serviceId, companyId } });
      if (!product) throw HttpError.notFound('Produto não encontrado.');
      data.service = { connect: { id: product.id } };
      if (input.name === undefined) data.name = product.name;
      if (input.priceCents === undefined) data.priceCents = product.priceCents;
    } else {
      data.service = { disconnect: true };
    }
  }
  if (input.name !== undefined) data.name = input.name.trim();
  if (input.priceCents !== undefined) data.priceCents = input.priceCents;
  if (input.startDate !== undefined) data.startDate = input.startDate;
  if (input.dueDate !== undefined) data.dueDate = input.dueDate;
  if (input.notes !== undefined) data.notes = input.notes?.trim() || null;
  checkDates(input.startDate ?? existing.startDate, input.dueDate ?? existing.dueDate);
  return prisma.clientSubscription.update({ where: { id }, data, include });
}

// Cancela a conta do cliente: esse período e os já pagos à frente DA MESMA
// conta (as outras contas do cliente continuam). O cliente perde o acesso
// dela (o bot passa a tratar como vencida).
export async function cancel(companyId: string, id: string, now = new Date()) {
  const subscription = await prisma.clientSubscription.findFirst({ where: { id, companyId }, include: { service: { select: { productGroupId: true } } } });
  if (!subscription) throw HttpError.notFound('Assinatura não encontrada.');
  const key = lineKey(subscription);
  const rows = await prisma.clientSubscription.findMany({
    where: { companyId, clientId: subscription.clientId, canceledAt: null, OR: [{ id }, { dueDate: { gte: toIsoDate(now) } }] },
    include: { service: { select: { productGroupId: true } } },
  });
  const ids = rows.filter((r) => r.id === id || lineKey(r) === key).map((r) => r.id);
  await prisma.clientSubscription.updateMany({ where: { id: { in: ids } }, data: { canceledAt: now } });
  return prisma.clientSubscription.findUniqueOrThrow({ where: { id }, include });
}

export async function remove(companyId: string, id: string) {
  await requireSubscription(companyId, id);
  await prisma.clientSubscription.delete({ where: { id } });
}

// ---------- Usado pelo bot ----------

// Assinatura atual do cliente. Vencida quando o vencimento já passou (o dia
// do vencimento ainda vale).
export async function currentSubscription(companyId: string, clientId: string, now = new Date()) {
  const subscription = await prisma.clientSubscription.findFirst({
    where: { companyId, clientId, canceledAt: null },
    orderBy: [{ dueDate: 'desc' }, { createdAt: 'desc' }],
    include: { service: true },
  });
  if (!subscription) return null;
  return { subscription, expired: subscription.dueDate < toIsoDate(now) };
}

// Venda feita pelo bot: um mês a partir de hoje.
// Continua a conta antiga do cliente no mesmo produto/grupo, se já terminou.
export async function registerBotSale(companyId: string, clientId: string, product: Service, notes: string, now = new Date()) {
  const startDate = toIsoDate(now);
  const lines = await clientLines(prisma, companyId, clientId);
  const previous = continueLine(lines, productKey({ serviceId: product.id, name: product.name, service: { productGroupId: product.productGroupId } }), startDate, new Set());
  return prisma.clientSubscription.create({
    data: {
      companyId,
      clientId,
      lineId: previous === undefined ? randomUUID() : previous,
      serviceId: product.id,
      name: product.name,
      priceCents: product.priceCents,
      startDate,
      dueDate: addMonths(startDate, 1),
      source: Source.BOT,
      notes,
    },
  });
}

// Clientes em dia com cada produto (para dividir as contas de acesso).
export async function activeClientsOf(companyId: string, serviceId: string, now = new Date()) {
  const rows = await prisma.clientSubscription.findMany({
    where: { companyId, serviceId, canceledAt: null, dueDate: { gte: toIsoDate(now) } },
    distinct: ['clientId'],
    select: { clientId: true },
  });
  return rows.length;
}

// Quantas pessoas ativas (em dia, não canceladas) em cada produto/conta, de
// uma vez só. Conta clientes distintos por produto — o mesmo cliente em dois
// produtos conta uma vez em cada. Produtos sem ninguém ficam de fora do mapa
// (quem chama assume 0). Usado no catálogo para custo/lucro.
export async function activeClientsByService(companyId: string, now = new Date()): Promise<Map<string, number>> {
  const rows = await prisma.clientSubscription.findMany({
    where: { companyId, serviceId: { not: null }, canceledAt: null, dueDate: { gte: toIsoDate(now) } },
    distinct: ['serviceId', 'clientId'],
    select: { serviceId: true },
  });
  const byService = new Map<string, number>();
  for (const { serviceId } of rows) {
    if (!serviceId) continue;
    byService.set(serviceId, (byService.get(serviceId) ?? 0) + 1);
  }
  return byService;
}

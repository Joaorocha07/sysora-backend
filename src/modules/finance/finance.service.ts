import { AppointmentStatus, Prisma } from '@prisma/client';
import { HttpError } from '../../lib/httpError';
import { prisma } from '../../lib/prisma';
import { pad, toIsoDate } from '../../lib/time';

// Financeiro (empresas com assinaturas liberadas, ex.: Hype).
// - Entradas: assinaturas vendidas (cada período na data da compra) e
//   atendimentos concluídos — o mesmo critério das vendas do painel (lib/sales.ts).
// - Saídas: gastos (expenses) na data em que foram pagos.
// - Contas a pagar (bills): marcar como paga cria o gasto da conta no mês.

export type BillInput = { name: string; amountCents: number; dueDate: string; recurring: boolean; category?: string | null; notes?: string | null };
export type ExpenseInput = { description: string; amountCents: number; date: string; category?: string | null; notes?: string | null };
export type PayInput = { month: string; date?: string; amountCents?: number };

const lastDayOf = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m, 0).getDate();
};

// Vencimento da conta no mês (AAAA-MM), ou null se ela não vence nele.
// Mensal: mesmo dia de dueDate (sem esse dia no mês, o último), a partir do
// mês de dueDate. Avulsa: só no mês de dueDate.
export function occurrenceIn(bill: { dueDate: string; recurring: boolean }, month: string): string | null {
  const first = bill.dueDate.slice(0, 7);
  if (!bill.recurring) return first === month ? bill.dueDate : null;
  if (month < first) return null;
  const day = Math.min(Number(bill.dueDate.slice(8, 10)), lastDayOf(month));
  return `${month}-${pad(day)}`;
}

// ----- Sócios -----
// Sócio = membro da equipe com partnerSince (data de entrada) e partnerSharePct.
// Ele divide o lucro e as despesas só do que aconteceu a partir da entrada.
export type Partner = { membershipId: string; userId: string; name: string; email: string; role: string; since: string; sharePct: number };

export async function listPartners(companyId: string): Promise<Partner[]> {
  const rows = await prisma.companyMembership.findMany({
    where: { companyId, partnerSince: { not: null } },
    orderBy: { partnerSince: 'asc' },
    select: { id: true, userId: true, role: true, partnerSince: true, partnerSharePct: true, user: { select: { name: true, email: true } } },
  });
  return rows.map((m) => ({
    membershipId: m.id, userId: m.userId, name: m.user.name, email: m.user.email, role: m.role,
    since: m.partnerSince!, sharePct: m.partnerSharePct ?? 50,
  }));
}

// Sócio logado nesta empresa (nulo = não é sócio).
export async function partnerOf(companyId: string, userId: string): Promise<Partner | null> {
  return (await listPartners(companyId)).find((p) => p.userId === userId) ?? null;
}

export async function setPartner(companyId: string, membershipId: string, input: { since: string; sharePct: number }) {
  const membership = await prisma.companyMembership.findFirst({ where: { id: membershipId, companyId } });
  if (!membership) throw HttpError.notFound('Membro da equipe não encontrado.');
  // O admin principal não vira sócio por aqui (a empresa ficaria sem dono).
  if (membership.role === 'ADMIN' && !membership.partnerSince) throw HttpError.badRequest('O administrador principal não pode ser sócio. Escolha outra pessoa da equipe.');
  const others = (await listPartners(companyId)).filter((p) => p.membershipId !== membershipId);
  const used = others.reduce((sum, p) => sum + p.sharePct, 0);
  if (used + input.sharePct > 100) throw HttpError.badRequest(`Os sócios já somam ${used}%. O máximo para este é ${100 - used}%.`);
  await prisma.companyMembership.update({ where: { id: membershipId }, data: { role: 'ADMIN', partnerSince: input.since, partnerSharePct: input.sharePct } });
  return (await listPartners(companyId)).find((p) => p.membershipId === membershipId)!;
}

export async function removePartner(companyId: string, membershipId: string) {
  const { count } = await prisma.companyMembership.updateMany({ where: { id: membershipId, companyId }, data: { role: 'EMPLOYEE', partnerSince: null, partnerSharePct: null } });
  if (!count) throw HttpError.notFound('Membro da equipe não encontrado.');
}

const share = (cents: number, pct: number) => Math.round((cents * pct) / 100);

// viewer: sócio logado. Ele só enxerga a partir da data de entrada.
export async function summary(companyId: string, from: string, to: string, viewer: Partner | null = null) {
  if (to < from) throw HttpError.badRequest('A data final precisa ser depois da inicial.');
  if (viewer && from < viewer.since) from = viewer.since;
  if (to < from) {
    return {
      from, to, totals: { revenueCents: 0, expensesCents: 0, profitCents: 0, sales: 0, expenses: 0 },
      income: [], expenses: [], categories: [], partners: viewer ? [splitOf(viewer, [], [])] : [], viewer,
    };
  }
  const [subscriptions, appointments, expenses] = await Promise.all([
    prisma.clientSubscription.findMany({
      where: { companyId, startDate: { gte: from, lte: to } },
      orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
      select: { id: true, name: true, priceCents: true, startDate: true, source: true, client: { select: { id: true, name: true } } },
    }),
    prisma.appointment.findMany({
      where: { companyId, status: AppointmentStatus.COMPLETED, date: { gte: from, lte: to } },
      orderBy: { date: 'desc' },
      select: { id: true, date: true, totalCents: true, client: { select: { id: true, name: true } }, items: { select: { name: true, priceCents: true } } },
    }),
    prisma.companyExpense.findMany({
      where: { companyId, date: { gte: from, lte: to } },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    }),
  ]);
  const realExpenses = expenses.map((e) => ({ ...e, estimated: false }));
  const estimated = await estimatedAccountCosts(companyId, from, to);
  const allExpenses = [...realExpenses, ...estimated].sort((a, b) => b.date.localeCompare(a.date));

  const income = [
    ...subscriptions.map((s) => ({
      id: s.id, kind: 'subscription' as const, date: s.startDate, description: s.name, client: s.client, cents: s.priceCents, source: s.source,
    })),
    ...appointments.map((a) => ({
      id: a.id, kind: 'appointment' as const, date: a.date,
      description: a.items.length ? a.items.map((i) => i.name).join(', ') : 'Atendimento',
      client: a.client,
      // Igual ao painel: soma dos itens (agendamento antigo sem itens: o total).
      cents: a.items.length ? a.items.reduce((sum, i) => sum + i.priceCents, 0) : a.totalCents,
      source: null,
    })),
  ].sort((a, b) => b.date.localeCompare(a.date));

  const revenueCents = income.reduce((sum, i) => sum + i.cents, 0);
  const expensesCents = allExpenses.reduce((sum, e) => sum + e.amountCents, 0);

  // Gastos por categoria (sem categoria: "Outros").
  const byCategory = new Map<string, number>();
  for (const e of allExpenses) {
    const key = e.category?.trim() || 'Outros';
    byCategory.set(key, (byCategory.get(key) ?? 0) + e.amountCents);
  }

  return {
    from, to,
    totals: {
      revenueCents, expensesCents, profitCents: revenueCents - expensesCents,
      sales: income.length, expenses: allExpenses.length,
    },
    income,
    expenses: allExpenses,
    categories: [...byCategory.entries()].map(([name, cents]) => ({ name, cents })).sort((a, b) => b.cents - a.cents),
    // Divisão: cada sócio conta só o que foi a partir da entrada dele.
    partners: (viewer ? [viewer] : await listPartners(companyId)).map((p) => splitOf(p, income, allExpenses)),
    viewer,
  };
}

function splitOf(p: Partner, income: { date: string; cents: number }[], expenses: { date: string; amountCents: number }[]) {
  const revenueCents = income.filter((i) => i.date >= p.since).reduce((sum, i) => sum + i.cents, 0);
  const expensesCents = expenses.filter((e) => e.date >= p.since).reduce((sum, e) => sum + e.amountCents, 0);
  const profitCents = revenueCents - expensesCents;
  return {
    membershipId: p.membershipId, name: p.name, since: p.since, sharePct: p.sharePct,
    revenueCents, expensesCents, profitCents,
    shareProfitCents: share(profitCents, p.sharePct), shareExpensesCents: share(expensesCents, p.sharePct),
    restProfitCents: profitCents - share(profitCents, p.sharePct), restExpensesCents: expensesCents - share(expensesCents, p.sharePct),
  };
}

// Custo das contas de acesso nos meses ANTERIORES ao atual (antes de existir
// o controle de pagamento): cada produto com custo que teve ao menos uma
// pessoa em dia no mês entra uma vez, com o custo atual do catálogo, no dia
// do vencimento da conta (sem vencimento: dia 1º). Se aquele mês da conta já
// tem pagamento registrado, vale o pagamento. Do mês atual em diante, só os
// pagamentos ("Renovar"/"Pago") contam.
const ESTIMATE_PREFIX = 'estimate:';
export const isEstimateId = (id: string) => id.startsWith(ESTIMATE_PREFIX);

const nextMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
};

async function estimatedAccountCosts(companyId: string, from: string, to: string) {
  const current = toIsoDate(new Date()).slice(0, 7);
  const lastMonth = to.slice(0, 7) < current ? to.slice(0, 7) : null;
  if (!lastMonth && from.slice(0, 7) >= current) return [];
  const until = lastMonth ?? (() => { const [y, m] = current.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`; })();
  const firstMonth = from.slice(0, 7);
  if (firstMonth > until) return [];

  const products = await prisma.service.findMany({
    where: { companyId, kind: 'PRODUCT', costCents: { gt: 0 } },
    select: { id: true, name: true, costCents: true, bill: { select: { dueDate: true, expenses: { select: { billMonth: true } } } } },
  });
  if (!products.length) return [];
  const periods = await prisma.clientSubscription.findMany({
    where: { companyId, serviceId: { in: products.map((p) => p.id) }, startDate: { lte: `${until}-31` }, dueDate: { gte: `${firstMonth}-01` } },
    select: { serviceId: true, startDate: true, dueDate: true, canceledAt: true },
  });

  const rows = [];
  for (let month = firstMonth; month <= until; month = nextMonth(month)) {
    const start = `${month}-01`;
    const end = `${month}-${pad(lastDayOf(month))}`;
    for (const p of products) {
      if (p.bill?.expenses.some((e) => e.billMonth === month)) continue;
      const used = periods.some((s) => s.serviceId === p.id && s.startDate <= end && s.dueDate >= start
        && (!s.canceledAt || toIsoDate(s.canceledAt) >= start));
      if (!used) continue;
      const day = p.bill ? Math.min(Number(p.bill.dueDate.slice(8, 10)), lastDayOf(month)) : 1;
      const date = `${month}-${pad(day)}`;
      if (date < from || date > to) continue;
      rows.push({
        id: `${ESTIMATE_PREFIX}${p.id}:${month}`, description: p.name, amountCents: p.costCents, date,
        category: ACCOUNT_CATEGORY, notes: null, billId: null, billMonth: month, estimated: true,
      });
    }
  }
  return rows;
}

// Contas do mês com o vencimento nele e o pagamento (se já foi paga).
export async function billsOfMonth(companyId: string, month: string) {
  const bills = await prisma.bill.findMany({
    where: { companyId },
    orderBy: [{ name: 'asc' }],
    include: { expenses: { where: { billMonth: month } } },
  });
  const rows = bills.flatMap(({ expenses, ...bill }) => {
    const dueOn = occurrenceIn(bill, month);
    if (!dueOn) return [];
    const paid = expenses[0] ?? null;
    return [{ ...bill, month, dueOn, payment: paid ? { id: paid.id, date: paid.date, amountCents: paid.amountCents } : null }];
  }).sort((a, b) => a.dueOn.localeCompare(b.dueOn));

  const today = toIsoDate(new Date());
  const open = rows.filter((r) => !r.payment);
  return {
    month,
    bills: rows,
    totals: {
      totalCents: rows.reduce((sum, r) => sum + (r.payment?.amountCents ?? r.amountCents), 0),
      paidCents: rows.reduce((sum, r) => sum + (r.payment?.amountCents ?? 0), 0),
      openCents: open.reduce((sum, r) => sum + r.amountCents, 0),
      overdue: open.filter((r) => r.dueOn < today).length,
    },
  };
}

async function requireBill(companyId: string, id: string) {
  const bill = await prisma.bill.findFirst({ where: { id, companyId } });
  if (!bill) throw HttpError.notFound('Conta não encontrada.');
  return bill;
}

export function createBill(companyId: string, input: BillInput) {
  return prisma.bill.create({ data: { companyId, ...input } });
}

export async function updateBill(companyId: string, id: string, input: Partial<BillInput>) {
  await requireBill(companyId, id);
  return prisma.bill.update({ where: { id }, data: input });
}

// Os gastos já pagos ficam (sem a conta vinculada).
export async function removeBill(companyId: string, id: string) {
  await requireBill(companyId, id);
  await prisma.bill.delete({ where: { id } });
}

// Marca a conta do mês como paga: registra o gasto (na data do pagamento,
// hoje se não informada; valor da conta se não informado).
export async function payBill(companyId: string, id: string, input: PayInput) {
  const bill = await requireBill(companyId, id);
  if (!occurrenceIn(bill, input.month)) throw HttpError.badRequest('Esta conta não vence neste mês.');
  try {
    return await prisma.companyExpense.create({
      data: {
        companyId,
        description: bill.name,
        amountCents: input.amountCents ?? bill.amountCents,
        date: input.date ?? toIsoDate(new Date()),
        category: bill.category,
        billId: bill.id,
        billMonth: input.month,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw HttpError.conflict('Esta conta já está paga neste mês.');
    throw err;
  }
}

// Desfaz o pagamento: apaga o gasto da conta no mês.
export async function unpayBill(companyId: string, id: string, month: string) {
  await requireBill(companyId, id);
  const { count } = await prisma.companyExpense.deleteMany({ where: { companyId, billId: id, billMonth: month } });
  if (!count) throw HttpError.notFound('Esta conta não está paga neste mês.');
}

export function createExpense(companyId: string, input: ExpenseInput) {
  return prisma.companyExpense.create({ data: { companyId, ...input } });
}

async function requireExpense(companyId: string, id: string) {
  const expense = await prisma.companyExpense.findFirst({ where: { id, companyId } });
  if (!expense) throw HttpError.notFound('Gasto não encontrado.');
  return expense;
}

export async function updateExpense(companyId: string, id: string, input: Partial<ExpenseInput>) {
  await requireExpense(companyId, id);
  return prisma.companyExpense.update({ where: { id }, data: input });
}

// Apagar o gasto de uma conta paga volta a conta para "a pagar".
export async function removeExpense(companyId: string, id: string) {
  await requireExpense(companyId, id);
  await prisma.companyExpense.delete({ where: { id } });
}

// ----- Contas de acesso do catálogo -----
// O custo mensal e o vencimento cadastrados no produto viram uma conta a pagar
// mensal (Bill com serviceId). dueDate: undefined = não mudou (só acompanha
// nome e custo); null = tirou o vencimento (apaga a conta). Sem custo ou sem
// ser produto, a conta é apagada. Os pagamentos já feitos ficam nos gastos.
export const ACCOUNT_CATEGORY = 'Contas de acesso';

export async function syncServiceBill(
  companyId: string,
  service: { id: string; name: string; costCents: number; kind: string },
  dueDate: string | null | undefined,
) {
  const existing = await prisma.bill.findUnique({ where: { serviceId: service.id } });
  const keep = service.kind === 'PRODUCT' && service.costCents > 0 && dueDate !== null && (dueDate !== undefined || existing);
  if (!keep) {
    if (existing) await prisma.bill.delete({ where: { id: existing.id } });
    return null;
  }
  const data = { name: service.name, amountCents: service.costCents, ...(dueDate ? { dueDate } : {}) };
  if (existing) return prisma.bill.update({ where: { id: existing.id }, data });
  return prisma.bill.create({
    data: { companyId, serviceId: service.id, recurring: true, category: ACCOUNT_CATEGORY, ...data, dueDate: dueDate! },
  });
}

// Situação no mês de cada conta de acesso com vencimento (para o catálogo).
export async function serviceBillsOfMonth(companyId: string, month: string) {
  const bills = await prisma.bill.findMany({
    where: { companyId, serviceId: { not: null } },
    include: { expenses: { where: { billMonth: month } } },
  });
  const byService = new Map<string, { id: string; dueDate: string; month: string; dueOn: string | null; payment: { date: string; amountCents: number } | null }>();
  for (const { expenses, ...bill } of bills) {
    const paid = expenses[0];
    byService.set(bill.serviceId!, {
      id: bill.id, dueDate: bill.dueDate, month, dueOn: occurrenceIn(bill, month),
      payment: paid ? { date: paid.date, amountCents: paid.amountCents } : null,
    });
  }
  return byService;
}

async function requireServiceBill(companyId: string, serviceId: string) {
  const bill = await prisma.bill.findFirst({ where: { companyId, serviceId } });
  if (!bill) throw HttpError.badRequest('Cadastre o custo e o vencimento desta conta antes de marcar como paga.');
  return bill;
}

// "Pago" no catálogo: paga a conta do produto no mês (hoje, valor do custo).
export async function payServiceBill(companyId: string, serviceId: string, month: string) {
  const bill = await requireServiceBill(companyId, serviceId);
  return payBill(companyId, bill.id, { month });
}

export async function unpayServiceBill(companyId: string, serviceId: string, month: string) {
  const bill = await requireServiceBill(companyId, serviceId);
  await unpayBill(companyId, bill.id, month);
}

// "Renovar" no catálogo: marca a conta como paga (gasto de hoje no
// Financeiro). Sem vencimento cadastrado, hoje vira o dia do vencimento
// mensal. Paga o primeiro mês em aberto a partir do atual.
export async function renewServiceBill(companyId: string, serviceId: string) {
  const service = await prisma.service.findFirst({ where: { id: serviceId, companyId } });
  if (!service) throw HttpError.notFound('Conta não encontrada.');
  if (service.costCents <= 0) throw HttpError.badRequest('Cadastre o custo da conta por mês antes de renovar.');
  const today = toIsoDate(new Date());
  const bill = (await prisma.bill.findUnique({ where: { serviceId }, include: { expenses: { select: { billMonth: true } } } }))
    ?? { ...(await syncServiceBill(companyId, service, today))!, expenses: [] as { billMonth: string | null }[] };
  const paid = new Set(bill.expenses.map((e) => e.billMonth));
  let month = today.slice(0, 7);
  for (let i = 0; i < 24 && (paid.has(month) || !occurrenceIn(bill, month)); i++) month = nextMonth(month);
  const expense = await payBill(companyId, bill.id, { month, date: today });
  return { expense, month };
}

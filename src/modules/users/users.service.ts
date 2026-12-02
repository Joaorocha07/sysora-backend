import { MembershipStatus, Prisma, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { HttpError } from '../../lib/httpError';
import { hashPassword } from '../../lib/password';
import { PLANS } from '../../lib/plans';
import { uniqueInviteCode } from '../../lib/inviteCode';

// Equipe de uma empresa: administradores e funcionários. O admin master não
// aparece aqui (ele acessa qualquer empresa sem vínculo).
//
// Níveis:
// - Admin principal (dono): ADMIN sem partnerSince. Pode tudo.
// - Sócio: ADMIN com partnerSince. Vê as telas que o dono liberar; adiciona e
//   edita só funcionários (e escolhe as telas deles). Não mexe no dono nem em
//   outros sócios, e não cria administradores.
// - Funcionário: EMPLOYEE, com as telas que o dono ou o sócio liberarem.

export type PartnerInput = { since: string; sharePct: number } | null;
// Quem está mexendo na equipe. owner = admin principal (ou admin master).
export type Actor = { userId: string; owner: boolean };

const OWNER_ONLY = 'Só o administrador principal pode fazer isso.';

export async function actorOf(userId: string, companyId: string, isSuperAdmin = false): Promise<Actor> {
  if (isSuperAdmin) return { userId, owner: true };
  const m = await prisma.companyMembership.findUnique({ where: { userId_companyId: { userId, companyId } } });
  return { userId, owner: Boolean(m && m.role === Role.ADMIN && !m.partnerSince) };
}

// O que a pessoa logada pode ver (menu e telas).
export async function accessOf(userId: string, companyId: string, isSuperAdmin = false) {
  if (isSuperAdmin) return { owner: true, partner: false, screens: null };
  const m = await prisma.companyMembership.findUnique({ where: { userId_companyId: { userId, companyId } } });
  if (!m) return { owner: false, partner: false, screens: [] as string[] };
  const partner = Boolean(m.partnerSince);
  return { owner: m.role === Role.ADMIN && !partner, partner, screens: (m.screens as string[] | null) ?? null };
}

const isOwnerMembership = (m: { role: Role; partnerSince: string | null }) => m.role === Role.ADMIN && !m.partnerSince;

// Os sócios juntos não passam de 100%.
async function assertPartnerShare(companyId: string, membershipId: string | null, sharePct: number) {
  const others = await prisma.companyMembership.aggregate({
    where: { companyId, partnerSince: { not: null }, ...(membershipId ? { id: { not: membershipId } } : {}) },
    _sum: { partnerSharePct: true },
  });
  const used = others._sum.partnerSharePct ?? 0;
  if (used + sharePct > 100) throw HttpError.badRequest(`Os sócios já somam ${used}%. O máximo para este é ${100 - used}%.`);
}

// role + partner da entrada viram os campos do vínculo (sócio = ADMIN).
function accessData(role: Role | undefined, partner: PartnerInput | undefined, screens: string[] | null | undefined) {
  const data: Prisma.CompanyMembershipUncheckedUpdateInput = {};
  if (partner) Object.assign(data, { role: Role.ADMIN, partnerSince: partner.since, partnerSharePct: partner.sharePct });
  else {
    if (role) data.role = role;
    if (partner === null) Object.assign(data, { partnerSince: null, partnerSharePct: null });
  }
  if (screens !== undefined) data.screens = screens === null ? Prisma.DbNull : screens;
  return data;
}

type MemberWithUser = {
  id: string;
  role: Role;
  active: boolean;
  createdAt: Date;
  partnerSince: string | null;
  partnerSharePct: number | null;
  screens: Prisma.JsonValue;
  user: { id: string; name: string; email: string; phone: string | null; active: boolean; avatarUrl: string | null };
};

function toMember(m: MemberWithUser) {
  return {
    membershipId: m.id,
    id: m.user.id,
    name: m.user.name,
    email: m.user.email,
    phone: m.user.phone,
    avatarUrl: m.user.avatarUrl,
    role: m.role,
    active: m.active && m.user.active,
    createdAt: m.createdAt,
    partner: m.partnerSince ? { since: m.partnerSince, sharePct: m.partnerSharePct ?? 50 } : null,
    owner: isOwnerMembership(m),
    screens: (m.screens as string[] | null) ?? null,
  };
}

export async function listMembers(companyId: string) {
  const memberships = await prisma.companyMembership.findMany({
    where: { companyId, status: MembershipStatus.ACTIVE, user: { isSuperAdmin: false } },
    include: { user: true },
    orderBy: { createdAt: 'asc' },
  });
  return memberships.map(toMember);
}

export async function assertSeatAvailable(companyId: string) {
  const [company, used] = await Promise.all([
    prisma.company.findUniqueOrThrow({ where: { id: companyId }, include: { account: true } }),
    prisma.companyMembership.count({ where: { companyId, active: true, status: MembershipStatus.ACTIVE, user: { isSuperAdmin: false } } }),
  ]);
  const plan = PLANS[company.account.plan];
  // Vagas = o administrador (dono) + maxEmployees funcionários.
  if (used >= plan.maxEmployees + 1) {
    const hint = company.account.plan === 'INICIAL' ? ` Passe para o plano Avançado para ter até ${PLANS.AVANCADO.maxEmployees}.` : '';
    throw HttpError.forbidden(`O plano ${plan.name} permite o administrador e até ${plan.maxEmployees} funcionários ativos por empresa.${hint}`);
  }
}

export type MemberInput = {
  name: string; email: string; phone?: string | null; password: string; role: Role;
  partner?: PartnerInput; screens?: string[] | null;
};

export async function createMember(actor: Actor, companyId: string, input: MemberInput) {
  if (!actor.owner && (input.role !== Role.EMPLOYEE || input.partner)) throw HttpError.forbidden('O sócio só adiciona funcionários.');
  if (input.partner) await assertPartnerShare(companyId, null, input.partner.sharePct);
  await assertSeatAvailable(companyId);

  let user = await prisma.user.findUnique({ where: { email: input.email } });
  if (user?.isSuperAdmin) throw HttpError.conflict('Este e-mail pertence a um administrador master.');
  if (user) {
    const existing = await prisma.companyMembership.findUnique({ where: { userId_companyId: { userId: user.id, companyId } } });
    // Já tinha pedido acesso pelo cadastro: cadastrar à mão equivale a aprovar
    // (inclusive um pedido recusado antes).
    if (existing?.status === MembershipStatus.REJECTED) {
      await prisma.companyMembership.update({ where: { id: existing.id }, data: { status: MembershipStatus.PENDING } });
    }
    if (existing && existing.status !== MembershipStatus.ACTIVE) return approveMember(actor, companyId, existing.id, input.role, input.screens);
    if (existing) throw HttpError.conflict('Este e-mail já faz parte da equipe.');
  } else {
    user = await prisma.user.create({
      data: { name: input.name, email: input.email, phone: input.phone || null, passwordHash: await hashPassword(input.password) },
    });
  }

  const membership = await prisma.companyMembership.create({
    data: { userId: user.id, companyId, role: input.role },
  });
  await prisma.companyMembership.update({ where: { id: membership.id }, data: accessData(input.role, input.partner, input.screens) });
  return toMember(await findMembership(companyId, membership.id));
}

async function findMembership(companyId: string, membershipId: string) {
  const membership = await prisma.companyMembership.findFirst({
    where: { id: membershipId, companyId, status: MembershipStatus.ACTIVE, user: { isSuperAdmin: false } },
    include: { user: true },
  });
  if (!membership) throw HttpError.notFound('Usuário não encontrado nesta empresa.');
  return membership;
}

// Toda empresa precisa manter um administrador principal ativo (sócio não conta).
async function protectLastAdmin(companyId: string, membershipId: string) {
  const target = await findMembership(companyId, membershipId);
  if (!isOwnerMembership(target) || !target.active) return;
  const admins = await prisma.companyMembership.count({
    where: { companyId, role: Role.ADMIN, partnerSince: null, active: true, status: MembershipStatus.ACTIVE, user: { isSuperAdmin: false } },
  });
  if (admins <= 1) throw HttpError.badRequest('Mantenha pelo menos um administrador principal ativo na empresa.');
}

export async function updateMember(
  actor: Actor,
  companyId: string,
  membershipId: string,
  input: { name?: string; phone?: string | null; role?: Role; active?: boolean; password?: string; partner?: PartnerInput; screens?: string[] | null },
) {
  const membership = await findMembership(companyId, membershipId);
  const self = membership.userId === actor.userId;
  const changesAccess = input.role !== undefined || input.active !== undefined || input.partner !== undefined || input.screens !== undefined;
  if (!actor.owner) {
    // Sócio: edita funcionários; em si mesmo, só nome, telefone e senha.
    const employee = membership.role === Role.EMPLOYEE && !membership.partnerSince;
    if (self ? changesAccess : !employee) throw HttpError.forbidden(OWNER_ONLY);
    if (input.role === Role.ADMIN || input.partner) throw HttpError.forbidden('O sócio só adiciona funcionários.');
  }
  const losesOwner = input.active === false || input.role === Role.EMPLOYEE || Boolean(input.partner);
  if (self && losesOwner && isOwnerMembership(membership)) {
    throw HttpError.badRequest('Você não pode remover o seu próprio acesso de administrador principal.');
  }
  if (losesOwner) await protectLastAdmin(companyId, membershipId);
  if (input.partner) await assertPartnerShare(companyId, membershipId, input.partner.sharePct);
  if (input.active === true && !membership.active) await assertSeatAvailable(companyId);

  if (input.password) {
    // Senha é da conta, não da empresa: só troca se a pessoa não tiver acesso a outras empresas.
    const others = await prisma.companyMembership.count({ where: { userId: membership.userId, companyId: { not: companyId } } });
    if (others > 0) throw HttpError.forbidden('Este usuário também acessa outra empresa. Ele deve trocar a senha em "Esqueci minha senha".');
  }

  await prisma.$transaction([
    prisma.user.update({
      where: { id: membership.userId },
      data: {
        name: input.name,
        phone: input.phone,
        ...(input.password ? { passwordHash: await hashPassword(input.password) } : {}),
      },
    }),
    prisma.companyMembership.update({ where: { id: membershipId }, data: { ...accessData(input.role, input.partner, input.screens), active: input.active } }),
    ...(input.active === false || input.password
      ? [prisma.refreshToken.updateMany({ where: { userId: membership.userId, companyId, revokedAt: null }, data: { revokedAt: new Date() } })]
      : []),
  ]);

  return toMember(await findMembership(companyId, membershipId));
}

export async function removeMember(actor: Actor, companyId: string, membershipId: string) {
  const membership = await findMembership(companyId, membershipId);
  if (membership.userId === actor.userId) throw HttpError.badRequest('Você não pode remover a si mesmo.');
  if (!actor.owner && (membership.role !== Role.EMPLOYEE || membership.partnerSince)) throw HttpError.forbidden(OWNER_ONLY);
  await protectLastAdmin(companyId, membershipId);
  await prisma.$transaction([
    prisma.companyMembership.delete({ where: { id: membershipId } }),
    prisma.refreshToken.updateMany({ where: { userId: membership.userId, companyId, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);
}

// ============ Pedidos de acesso (cadastro do funcionário) ============

export async function listPending(companyId: string) {
  const memberships = await prisma.companyMembership.findMany({
    where: { companyId, status: MembershipStatus.PENDING },
    include: { user: true },
    orderBy: { createdAt: 'asc' },
  });
  return memberships.map(toMember);
}

async function findPending(companyId: string, membershipId: string) {
  const membership = await prisma.companyMembership.findFirst({ where: { id: membershipId, companyId, status: MembershipStatus.PENDING } });
  if (!membership) throw HttpError.notFound('Pedido de acesso não encontrado.');
  return membership;
}

export async function approveMember(actor: Actor, companyId: string, membershipId: string, role: Role = Role.EMPLOYEE, screens?: string[] | null) {
  if (!actor.owner && role !== Role.EMPLOYEE) throw HttpError.forbidden('O sócio só adiciona funcionários.');
  await findPending(companyId, membershipId);
  await assertSeatAvailable(companyId);
  const membership = await prisma.companyMembership.update({
    where: { id: membershipId },
    data: { status: MembershipStatus.ACTIVE, active: true, role, decidedAt: new Date(), ...(screens !== undefined ? { screens: screens === null ? Prisma.DbNull : screens } : {}) },
    include: { user: true },
  });
  return toMember(membership);
}

// Recusar fica registrado para o funcionário ver no perfil. Ele pode pedir de
// novo pelo convite (se foi engano), e o admin pode adicioná-lo direto.
export async function rejectMember(companyId: string, membershipId: string) {
  await findPending(companyId, membershipId);
  await prisma.companyMembership.update({ where: { id: membershipId }, data: { status: MembershipStatus.REJECTED, decidedAt: new Date() } });
}

// ============ Convites pessoais (perfil já configurado) ============

const INVITE_DAYS = 7;
export type InviteInput = { label?: string | null; role: Role; partner?: PartnerInput; screens?: string[] | null };

function toInvite(i: { id: string; code: string; label: string | null; role: Role; partnerSince: string | null; partnerSharePct: number | null; screens: Prisma.JsonValue; expiresAt: Date; createdAt: Date }) {
  return {
    id: i.id, code: i.code, label: i.label, role: i.role,
    partner: i.partnerSince ? { since: i.partnerSince, sharePct: i.partnerSharePct ?? 50 } : null,
    screens: (i.screens as string[] | null) ?? null,
    expiresAt: i.expiresAt, createdAt: i.createdAt,
  };
}

export async function listInvites(companyId: string) {
  const invites = await prisma.teamInvite.findMany({
    where: { companyId, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  return invites.map(toInvite);
}

export async function createInvite(actor: Actor, companyId: string, input: InviteInput) {
  if (!actor.owner && (input.role !== Role.EMPLOYEE || input.partner)) throw HttpError.forbidden('O sócio só convida funcionários.');
  if (input.partner) await assertPartnerShare(companyId, null, input.partner.sharePct);
  await assertSeatAvailable(companyId);
  const invite = await prisma.teamInvite.create({
    data: {
      companyId,
      code: await uniqueInviteCode(),
      label: input.label?.trim() || null,
      role: input.partner ? Role.ADMIN : input.role,
      partnerSince: input.partner?.since ?? null,
      partnerSharePct: input.partner?.sharePct ?? null,
      screens: input.role === Role.ADMIN && !input.partner ? Prisma.DbNull : input.screens ?? Prisma.DbNull,
      createdById: actor.userId,
      expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000),
    },
  });
  return toInvite(invite);
}

export async function cancelInvite(actor: Actor, companyId: string, id: string) {
  const invite = await prisma.teamInvite.findFirst({ where: { id, companyId, usedAt: null } });
  if (!invite) throw HttpError.notFound('Convite não encontrado.');
  // Sócio só cancela convite de funcionário.
  if (!actor.owner && invite.role !== Role.EMPLOYEE) throw HttpError.forbidden(OWNER_ONLY);
  await prisma.teamInvite.delete({ where: { id } });
}

// Convite pessoal válido pelo código (nulo = não é convite pessoal ou venceu).
export async function findOpenInvite(code: string) {
  const invite = await prisma.teamInvite.findUnique({ where: { code }, include: { company: { include: { account: true } } } });
  if (!invite || invite.usedAt || invite.expiresAt <= new Date() || !invite.company.active) return null;
  return invite;
}

// Quem se cadastrou pelo convite entra direto com o perfil configurado.
export async function acceptInvite(inviteId: string, userId: string) {
  const invite = await prisma.teamInvite.findUniqueOrThrow({ where: { id: inviteId } });
  await assertSeatAvailable(invite.companyId);
  const data = {
    role: invite.role, status: MembershipStatus.ACTIVE, active: true, decidedAt: new Date(),
    partnerSince: invite.partnerSince, partnerSharePct: invite.partnerSharePct,
    screens: invite.screens === null ? Prisma.DbNull : (invite.screens as Prisma.InputJsonValue),
  };
  const existing = await prisma.companyMembership.findUnique({ where: { userId_companyId: { userId, companyId: invite.companyId } } });
  if (existing?.status === MembershipStatus.ACTIVE) throw HttpError.conflict('Você já faz parte desta empresa. É só entrar.');
  // Uso único: marca o convite na mesma transação (dois cadastros ao mesmo tempo, só um entra).
  const { count } = await prisma.teamInvite.updateMany({ where: { id: invite.id, usedAt: null }, data: { usedAt: new Date(), usedByUserId: userId } });
  if (!count) throw HttpError.conflict('Este convite já foi usado. Peça outro ao administrador.');
  if (existing) await prisma.companyMembership.update({ where: { id: existing.id }, data });
  else await prisma.companyMembership.create({ data: { userId, companyId: invite.companyId, ...data } });
}

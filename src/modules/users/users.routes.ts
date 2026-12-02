import { Request, Response, Router } from 'express';
import { Role } from '@prisma/client';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { authenticate, companyOf, requireCompany, requireRole } from '../../middlewares/auth.middleware';
import { requireActiveSubscription } from '../../middlewares/subscription.middleware';
import { validate } from '../../middlewares/validate.middleware';
import { email, password } from '../auth/auth.schema';
import * as usersService from './users.service';

const phone = z.string().trim().max(30).nullish();
// Sócio: data de entrada e % do lucro. null = deixa de ser sócio.
const partner = z.object({
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida.'),
  sharePct: z.number().int().min(1, 'Informe a parte do sócio.').max(100),
}).nullable().optional();
// Telas liberadas (null = todas do perfil).
const screens = z.array(z.string().trim().min(1).max(40)).max(40).nullable().optional();

const createUserSchema = z.object({
  name: z.string().trim().min(2, 'Informe o nome completo.'),
  email,
  phone,
  password,
  role: z.nativeEnum(Role).default(Role.EMPLOYEE),
  partner,
  screens,
});

const updateUserSchema = z.object({
  name: z.string().trim().min(2).optional(),
  phone,
  role: z.nativeEnum(Role).optional(),
  active: z.boolean().optional(),
  password: password.optional(),
  partner,
  screens,
});

const approveSchema = z.object({ role: z.nativeEnum(Role).default(Role.EMPLOYEE), screens });

const actor = (req: Request) => usersService.actorOf(req.auth!.userId, companyOf(req), req.auth!.isSuperAdmin);

export const usersRouter = Router();

usersRouter.use(authenticate, requireCompany, requireActiveSubscription);

// Funcionários também listam a equipe (para atribuir atendimentos na agenda).
usersRouter.get('/', asyncHandler(async (req: Request, res: Response) => {
  return res.json({ users: await usersService.listMembers(companyOf(req)) });
}));

// O que a pessoa logada pode ver: dono, sócio e as telas liberadas.
usersRouter.get('/me/access', asyncHandler(async (req: Request, res: Response) => {
  return res.json(await usersService.accessOf(req.auth!.userId, companyOf(req), req.auth!.isSuperAdmin));
}));

// ----- Convites pessoais -----
const inviteSchema = z.object({
  label: z.string().trim().max(80).nullish(),
  role: z.nativeEnum(Role).default(Role.EMPLOYEE),
  partner,
  screens,
});

usersRouter.get('/invites', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  return res.json({ invites: await usersService.listInvites(companyOf(req)) });
}));

usersRouter.post('/invites', requireRole(Role.ADMIN), validate(inviteSchema), asyncHandler(async (req: Request, res: Response) => {
  return res.status(201).json({ invite: await usersService.createInvite(await actor(req), companyOf(req), req.body) });
}));

usersRouter.delete('/invites/:id', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  await usersService.cancelInvite(await actor(req), companyOf(req), req.params.id);
  return res.status(204).send();
}));

usersRouter.get('/pending', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  return res.json({ users: await usersService.listPending(companyOf(req)) });
}));

usersRouter.post('/:membershipId/approve', requireRole(Role.ADMIN), validate(approveSchema), asyncHandler(async (req: Request, res: Response) => {
  return res.json({ user: await usersService.approveMember(await actor(req), companyOf(req), req.params.membershipId, req.body.role, req.body.screens) });
}));

usersRouter.post('/:membershipId/reject', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  await usersService.rejectMember(companyOf(req), req.params.membershipId);
  return res.status(204).send();
}));

usersRouter.post('/', requireRole(Role.ADMIN), validate(createUserSchema), asyncHandler(async (req: Request, res: Response) => {
  return res.status(201).json({ user: await usersService.createMember(await actor(req), companyOf(req), req.body) });
}));

usersRouter.patch('/:membershipId', requireRole(Role.ADMIN), validate(updateUserSchema), asyncHandler(async (req: Request, res: Response) => {
  const user = await usersService.updateMember(await actor(req), companyOf(req), req.params.membershipId, req.body);
  return res.json({ user });
}));

usersRouter.delete('/:membershipId', requireRole(Role.ADMIN), asyncHandler(async (req: Request, res: Response) => {
  await usersService.removeMember(await actor(req), companyOf(req), req.params.membershipId);
  return res.status(204).send();
}));

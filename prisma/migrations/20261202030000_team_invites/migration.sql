-- Convite pessoal para a equipe (perfil já configurado, uso único).
CREATE TABLE "team_invites" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT,
    "role" "Role" NOT NULL DEFAULT 'EMPLOYEE',
    "partnerSince" TEXT,
    "partnerSharePct" INTEGER,
    "screens" JSONB,
    "createdById" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "usedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_invites_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "team_invites_code_key" ON "team_invites"("code");
CREATE INDEX "team_invites_companyId_idx" ON "team_invites"("companyId");

ALTER TABLE "team_invites" ADD CONSTRAINT "team_invites_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

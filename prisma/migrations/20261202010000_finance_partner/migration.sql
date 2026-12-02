-- Sócio no Financeiro: data de entrada e % do lucro/despesa.
ALTER TABLE "company_memberships" ADD COLUMN "partnerSince" TEXT;
ALTER TABLE "company_memberships" ADD COLUMN "partnerSharePct" INTEGER;

-- Telas liberadas por pessoa da equipe (nulo = todas do perfil).
ALTER TABLE "company_memberships" ADD COLUMN "screens" JSONB;

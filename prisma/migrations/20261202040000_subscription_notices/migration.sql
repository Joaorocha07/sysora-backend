-- Aviso de assinatura vencida separado do bot.
ALTER TABLE "company_settings" ADD COLUMN "subscriptionNoticesEnabled" BOOLEAN NOT NULL DEFAULT false;

-- Mantém como estava: quem tinha o bot ligado (e assinaturas) continua avisando.
UPDATE "company_settings" SET "subscriptionNoticesEnabled" = true WHERE "botEnabled" = true AND "clientSubscriptionsEnabled" = true;

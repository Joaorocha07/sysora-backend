-- Conta vendida (linha da assinatura): a compra e as renovações da mesma
-- conta têm o mesmo lineId; numa venda de várias contas, cada uma tem o seu.
-- Registros antigos ficam com nulo (uma linha por cliente + produto/grupo).

-- AlterTable
ALTER TABLE "client_subscriptions" ADD COLUMN "lineId" TEXT;

-- CreateIndex
CREATE INDEX "client_subscriptions_lineId_idx" ON "client_subscriptions"("lineId");

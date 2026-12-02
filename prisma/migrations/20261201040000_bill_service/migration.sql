-- Conta a pagar ligada a um produto do catálogo (conta de acesso): o custo e
-- o vencimento cadastrados no produto viram a conta mensal no Financeiro.

-- AlterTable
ALTER TABLE "bills" ADD COLUMN "serviceId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "bills_serviceId_key" ON "bills"("serviceId");

-- AddForeignKey
ALTER TABLE "bills" ADD CONSTRAINT "bills_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

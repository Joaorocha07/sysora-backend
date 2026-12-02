-- Grupos de produto viram um cadastro (tabela product_groups) escolhido num
-- select, no lugar do texto livre em services."productGroup". Os grupos já
-- digitados são copiados: um grupo por empresa + nome (sem diferenciar
-- maiúsculas), e cada produto aponta para o seu. A coluna de texto antiga
-- fica (sem uso) para não apagar nada.

-- CreateTable
CREATE TABLE "product_groups" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_groups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_groups_companyId_name_key" ON "product_groups"("companyId", "name");

-- AddForeignKey
ALTER TABLE "product_groups" ADD CONSTRAINT "product_groups_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "services" ADD COLUMN "productGroupId" TEXT;

-- Copia os grupos digitados (vale o nome escrito no produto mais antigo).
INSERT INTO "product_groups" ("id", "companyId", "name", "updatedAt")
SELECT gen_random_uuid()::text, g."companyId", g."name", CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT ON ("companyId", lower(trim("productGroup"))) "companyId", trim("productGroup") AS "name"
    FROM "services"
    WHERE "productGroup" IS NOT NULL AND trim("productGroup") <> ''
    ORDER BY "companyId", lower(trim("productGroup")), "createdAt"
) g;

UPDATE "services" s
SET "productGroupId" = pg."id"
FROM "product_groups" pg
WHERE pg."companyId" = s."companyId"
  AND s."productGroup" IS NOT NULL
  AND lower(pg."name") = lower(trim(s."productGroup"));

-- CreateIndex
CREATE INDEX "services_productGroupId_idx" ON "services"("productGroupId");

-- AddForeignKey
ALTER TABLE "services" ADD CONSTRAINT "services_productGroupId_fkey" FOREIGN KEY ("productGroupId") REFERENCES "product_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

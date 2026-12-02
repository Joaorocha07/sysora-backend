-- Grupo do produto (ex.: "ChatGPT"): junta contas diferentes do mesmo produto
-- nas assinaturas dos clientes (trocar de conta = renovação, não 1ª compra).

-- AlterTable
ALTER TABLE "services" ADD COLUMN     "productGroup" TEXT;

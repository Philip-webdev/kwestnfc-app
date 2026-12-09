/* Prisma client singleton. PostgreSQL is the source of truth for all
 * persistent state: users, cards, transactions, escalations, price grid. */
import { PrismaClient } from '@prisma/client'

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient }

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.KWN_DB_LOG === '1' ? ['info', 'warn', 'error'] : ['error'],
  })

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma
}

import 'reflect-metadata';
import { Migrator } from '@mikro-orm/migrations';
import { defineConfig } from '@mikro-orm/postgresql';

export default defineConfig({
  clientUrl:
    process.env.DATABASE_URL ??
    'postgresql://wagering:wagering@localhost:5433/wagering_db',

  // Entidades ORM serao registradas explicitamente na Fase 4 (sem poluir o dominio puro)
  entities: [],
  discovery: {
    // Permite rodar migrations SQL manuais na Fase 2 antes das entidades ORM existirem (Fase 4)
    warnWhenNoEntities: false,
  },

  // Garante isolamento estrito do Identity Map entre requisicoes concorrentes (forca em.fork() / em.transactional())
  allowGlobalContext: false,

  pool: {
    min: 2,
    max: 20,
  },

  extensions: [Migrator],

  migrations: {
    tableName: 'mikro_orm_migrations',
    path: './src/infrastructure/database/migrations',
    pathTs: './src/infrastructure/database/migrations',
    glob: '!(*.d).{js,ts}',
    transactional: true,
    allOrNothing: true,
    disableForeignKeys: false,
    safe: false,
    snapshot: false,
    emit: 'ts',
  },

  debug: process.env.MIKRO_ORM_DEBUG === 'true',
});

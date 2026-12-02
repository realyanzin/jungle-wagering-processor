import 'reflect-metadata';
import { Migrator } from '@mikro-orm/migrations';
import { defineConfig } from '@mikro-orm/postgresql';
import { ORM_ENTITIES } from './src/infrastructure/database/entities';

export default defineConfig({
  clientUrl:
    process.env.DATABASE_URL ??
    'postgresql://wagering:wagering@localhost:5433/wagering_db',

  // Entidades ORM separadas do dominio puro (src/domain/ continua sem decorators)
  entities: ORM_ENTITIES,
  discovery: {
    warnWhenNoEntities: true,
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

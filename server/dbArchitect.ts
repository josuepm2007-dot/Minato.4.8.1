import type {
  DbColumnSpec,
  DbDesignRequest,
  DbDesignResult,
  DbDialect,
  DbTableSpec,
} from './types.ts';

function sanitizeIdentifier(raw: string): string {
  const clean = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_]/g, '_');
  return clean || 'unnamed_item';
}

function mapSqlType(rawType: string, dialect: DbDialect): string {
  const t = String(rawType || 'TEXT').trim().toUpperCase();
  if (dialect === 'postgresql') {
    if (t === 'SERIAL' || t === 'AUTOINCREMENT') return 'SERIAL';
    if (t === 'DATETIME' || t === 'TIMESTAMP') return 'TIMESTAMPTZ';
    if (t === 'JSON') return 'JSONB';
    if (t === 'BOOL' || t === 'BOOLEAN') return 'BOOLEAN';
    return t;
  }
  if (dialect === 'mysql' || dialect === 'mariadb') {
    if (t === 'TIMESTAMPTZ') return 'DATETIME';
    if (t === 'JSONB') return 'JSON';
    if (t === 'TEXT' || t === 'STRING') return 'VARCHAR(255)';
    return t;
  }
  if (dialect === 'sqlserver') {
    if (t === 'BOOLEAN' || t === 'BOOL') return 'BIT';
    if (t === 'TIMESTAMPTZ' || t === 'TIMESTAMP') return 'DATETIME2';
    if (t === 'TEXT' || t === 'STRING') return 'NVARCHAR(MAX)';
    return t;
  }
  // sqlite default
  if (t === 'TIMESTAMPTZ' || t === 'DATETIME' || t === 'JSONB' || t === 'UUID') {
    return 'TEXT';
  }
  if (t === 'BOOLEAN' || t === 'BOOL') return 'INTEGER';
  return t;
}

function formatColumnDdl(col: DbColumnSpec, dialect: DbDialect): string {
  const name = sanitizeIdentifier(col.name);
  const mappedType = mapSqlType(col.type, dialect);
  const parts: string[] = [`  ${name} ${mappedType}`];
  if (col.primaryKey) {
    if (dialect === 'sqlite' && mappedType.includes('INT')) {
      parts.push('PRIMARY KEY AUTOINCREMENT');
    } else if ((dialect === 'mysql' || dialect === 'mariadb') && mappedType.includes('INT')) {
      parts.push('PRIMARY KEY AUTO_INCREMENT');
    } else if (dialect === 'sqlserver' && mappedType.includes('INT')) {
      parts.push('IDENTITY(1,1) PRIMARY KEY');
    } else {
      parts.push('PRIMARY KEY');
    }
  }
  if (col.nullable === false && !col.primaryKey) {
    parts.push('NOT NULL');
  }
  if (col.unique && !col.primaryKey) {
    parts.push('UNIQUE');
  }
  if (col.defaultValue !== undefined && col.defaultValue.trim() !== '') {
    parts.push(`DEFAULT ${col.defaultValue.trim()}`);
  }
  if (col.references?.table && col.references?.column) {
    const refTable = sanitizeIdentifier(col.references.table);
    const refCol = sanitizeIdentifier(col.references.column);
    const onDelete = col.references.onDelete
      ? ` ON DELETE ${col.references.onDelete.toUpperCase()}`
      : '';
    parts.push(`REFERENCES ${refTable}(${refCol})${onDelete}`);
  }
  return parts.join(' ');
}

function buildOrmSnippet(tables: DbTableSpec[], orm: 'drizzle' | 'prisma' | 'none'): string {
  if (orm === 'none') return '';
  if (orm === 'prisma') {
    return tables
      .map((tbl) => {
        const modelName = sanitizeIdentifier(tbl.name);
        const lines = tbl.columns.map((c) => {
          const upper = c.type.toUpperCase();
          const prismaType = upper.includes('INT')
            ? 'Int'
            : upper.includes('BOOL')
              ? 'Boolean'
              : upper.includes('TIME') || upper.includes('DATE')
                ? 'DateTime'
                : 'String';
          const opt = c.nullable === false || c.primaryKey ? '' : '?';
          const attrs: string[] = [];
          if (c.primaryKey) attrs.push('@id');
          if (c.unique && !c.primaryKey) attrs.push('@unique');
          return `  ${sanitizeIdentifier(c.name)} ${prismaType}${opt}${attrs.length ? ' ' + attrs.join(' ') : ''}`;
        });
        return `model ${modelName} {\n${lines.join('\n')}\n}`;
      })
      .join('\n\n');
  }

  // Drizzle ORM snippet
  return [
    `import { pgTable, serial, text, integer, boolean, timestamp } from 'drizzle-orm/pg-core';`,
    '',
    ...tables.map((tbl) => {
      const tName = sanitizeIdentifier(tbl.name);
      const cols = tbl.columns.map((c) => {
        const cName = sanitizeIdentifier(c.name);
        const upper = c.type.toUpperCase();
        let builder = `text('${cName}')`;
        if (c.primaryKey && upper.includes('INT')) builder = `serial('${cName}').primaryKey()`;
        else if (upper.includes('INT')) builder = `integer('${cName}')`;
        else if (upper.includes('BOOL')) builder = `boolean('${cName}')`;
        else if (upper.includes('TIME') || upper.includes('DATE')) builder = `timestamp('${cName}')`;
        if (c.nullable === false && !c.primaryKey) builder += '.notNull()';
        if (c.unique && !c.primaryKey) builder += '.unique()';
        return `  ${cName}: ${builder},`;
      });
      return `export const ${tName} = pgTable('${tName}', {\n${cols.join('\n')}\n});`;
    }),
  ].join('\n');
}

export function analyzeAndDesignDatabase(req: DbDesignRequest): DbDesignResult {
  const tables = Array.isArray(req.tables) ? req.tables : [];
  const tableNames = new Set(tables.map((t) => sanitizeIdentifier(t.name)));
  const indexRecommendations: string[] = [];
  const integrityWarnings: string[] = [];

  if (tables.length === 0) {
    integrityWarnings.push('El esquema no contiene tablas/colecciones definidas.');
  }

  // Mermaid ER diagram
  const erLines: string[] = ['erDiagram'];
  for (const tbl of tables) {
    const tName = sanitizeIdentifier(tbl.name);
    erLines.push(`  ${tName} {`);
    const hasPk = tbl.columns.some((c) => c.primaryKey);
    if (!hasPk) {
      integrityWarnings.push(
        `Tabla "${tName}" no tiene clave primaria (PRIMARY KEY) definida; añade una columna PK para integridad referencial.`
      );
    }

    const declaredIndexes = new Set(
      (tbl.indexes || []).flatMap((idx) => idx.columns.map((c) => sanitizeIdentifier(c)))
    );

    for (const col of tbl.columns) {
      const cName = sanitizeIdentifier(col.name);
      const cType = sanitizeIdentifier(col.type || 'string');
      const keyTag = col.primaryKey ? ' PK' : col.references ? ' FK' : col.unique ? ' UK' : '';
      erLines.push(`    ${cType} ${cName}${keyTag}`);

      if (col.references) {
        const refTable = sanitizeIdentifier(col.references.table);
        if (!tableNames.has(refTable)) {
          integrityWarnings.push(
            `Clave foránea "${tName}.${cName}" apunta a tabla "${refTable}", que no existe en este esquema.`
          );
        }
        if (!declaredIndexes.has(cName) && !col.primaryKey && !col.unique) {
          indexRecommendations.push(
            `CREATE INDEX idx_${tName}_${cName} ON ${tName}(${cName}); -- Acelera JOINs y DELETE CASCADE sobre FK`
          );
        }
      } else if (
        !col.primaryKey &&
        !col.unique &&
        !declaredIndexes.has(cName) &&
        /^(email|slug|status|state|tenant_id|user_id|created_at|updated_at)$/i.test(cName)
      ) {
        indexRecommendations.push(
          `CREATE INDEX idx_${tName}_${cName} ON ${tName}(${cName}); -- Columna frecuente de filtrado/ordenamiento`
        );
      }
    }
    erLines.push('  }');

    for (const col of tbl.columns) {
      if (col.references?.table) {
        const refTable = sanitizeIdentifier(col.references.table);
        erLines.push(`  ${refTable} ||--o{ ${tName} : "has ${tName}"`);
      }
    }
  }

  let ddlSql = '';
  let migrationSql = '';
  if (req.dialect === 'mongodb') {
    ddlSql = tables
      .map((tbl) => {
        const tName = sanitizeIdentifier(tbl.name);
        const required = tbl.columns
          .filter((c) => c.nullable === false || c.primaryKey)
          .map((c) => sanitizeIdentifier(c.name));
        const properties: Record<string, { bsonType: string }> = {};
        for (const c of tbl.columns) {
          const upper = c.type.toUpperCase();
          properties[sanitizeIdentifier(c.name)] = {
            bsonType: upper.includes('INT')
              ? 'int'
              : upper.includes('BOOL')
                ? 'bool'
                : upper.includes('DATE') || upper.includes('TIME')
                  ? 'date'
                  : 'string',
          };
        }
        return `db.createCollection("${tName}", {\n  validator: {\n    $jsonSchema: ${JSON.stringify(
          { bsonType: 'object', required, properties },
          null,
          2
        )}\n  }\n});`;
      })
      .join('\n\n');
    migrationSql = ddlSql;
  } else {
    const ddlBlocks: string[] = [];
    for (const tbl of tables) {
      const tName = sanitizeIdentifier(tbl.name);
      const colLines = tbl.columns.map((c) => formatColumnDdl(c, req.dialect));
      const idxLines = (tbl.indexes || []).map((idx) => {
        const cols = idx.columns.map(sanitizeIdentifier);
        const idxName = sanitizeIdentifier(idx.name || `idx_${tName}_${cols.join('_')}`);
        const uniq = idx.unique ? 'UNIQUE ' : '';
        return `CREATE ${uniq}INDEX IF NOT EXISTS ${idxName} ON ${tName}(${cols.join(', ')});`;
      });
      ddlBlocks.push(
        `CREATE TABLE IF NOT EXISTS ${tName} (\n${colLines.join(',\n')}\n);` +
          (idxLines.length > 0 ? `\n${idxLines.join('\n')}` : '')
      );
    }
    ddlSql = ddlBlocks.join('\n\n');
    migrationSql =
      req.dialect === 'sqlserver'
        ? `BEGIN TRANSACTION;\n\n${ddlSql}\n\nCOMMIT TRANSACTION;`
        : `BEGIN;\n\n${ddlSql}\n\nCOMMIT;`;
  }

  if (req.isProductionTarget && !req.hasBackupVerified) {
    integrityWarnings.push(
      'SEGURIDAD DE PRODUCCIÓN: Destino marcado como base de datos en producción sin backup verificado. No ejecutar migraciones directamente sin plan + respaldo previo + aprobación explícita.'
    );
  }

  return {
    dialect: req.dialect,
    erMermaid: erLines.join('\n'),
    ddlSql,
    migrationSql,
    ormSnippet: buildOrmSnippet(tables, req.orm || 'drizzle'),
    indexRecommendations,
    integrityWarnings,
    productionSafe: !req.isProductionTarget || Boolean(req.hasBackupVerified),
    requiresExplicitApproval: Boolean(req.isProductionTarget),
  };
}

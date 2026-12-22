import type {
  FilterCondition,
  FilterElement,
  FilterField,
  Range,
} from "./indexDatabase.type.ts";
import { encodeEmbedding } from "./embeddingCodec.ts";
import { normalizeFolderPath, splitPath } from "./utils/pathUtils.ts";
import { escapeLikeLiteral } from "./utils/sqlUtils.ts";
import { folderSubtreeSQL } from "./utils/folderSubtreeSQL.ts";
import { tables } from "./tables.ts";
import { faceFieldToSQL, faceFields } from "./faceFilterSQL.ts";

export type SQLPart = {
  where: string;
  params: unknown[];
};

const stringArrayJsonFields = new Set(["tags", "aiTags", "personInImage"]);

/** Fields with their own branch in `constraintToSQL`; none is a `files` column. */
const derivedFields = new Set([
  "relativePath",
  ...faceFields,
  "semanticImage",
  "semanticAudio",
  "transcriptSearch",
]);

// A filter key is interpolated into the SQL as a column name, and filters come
// straight from request JSON, share-token callers included. Only a real column
// may get that far: any other key is SQL, not a field.
const filterableFields = new Set([
  ...tables.files.columns.map((column) => column.name),
  ...derivedFields,
]);

/** A constraint that legitimately matches everything, as opposed to an invalid one. */
const UNCONSTRAINED = Symbol("unconstrained");

export class FilterCompileError extends Error {}

type FilterToSQLOptions = {
  /**
   * Throw on a clause that can't be compiled instead of dropping it. A dropped
   * clause widens the result, which a search can live with and a share cannot.
   */
  strict?: boolean;
};

/**
 * Converts a FilterElement to SQL WHERE clause and parameters.
 * Returns empty string for no filter.
 *
 * Always throws `FilterCompileError` on a key that is not a filterable field,
 * and on a `regex` constraint.
 */
export const filterToSQL = (
  filter: FilterElement,
  options: FilterToSQLOptions = {},
): SQLPart => {
  const parts: SQLPart[] = [];
  buildFilterSQL(filter, parts, options.strict === true);

  if (parts.length === 0) {
    return { where: "", params: [] };
  }

  if (parts.length === 1) {
    return parts[0];
  }

  // Join multiple parts (should only happen with logical operators)
  const where = parts.map((p) => p.where).join(" AND ");
  const params = parts.flatMap((p) => p.params);
  return { where, params };
};

const buildFilterSQL = (
  filter: FilterElement,
  results: SQLPart[],
  strict: boolean,
): void => {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) {
    if (strict) throw new FilterCompileError("A filter must be an object");
    return;
  }

  if ("operation" in filter) {
    if (!Array.isArray(filter.conditions)) {
      throw new FilterCompileError("A logical filter needs a conditions array");
    }

    if (filter.operation === "not") {
      // Only conditions[0] is meaningful — see the LogicalFilter doc comment.
      const [target] = filter.conditions;
      const subParts: SQLPart[] = [];
      if (target) buildFilterSQL(target, subParts, strict);
      if (subParts.length === 0) {
        // NOT of "everything" is "nothing"; skipping it would mean everything.
        if (strict) throw new FilterCompileError("A not filter needs a condition");
        return;
      }
      const where = subParts.map((p) => `(${p.where})`).join(" AND ");
      const params = subParts.flatMap((p) => p.params);
      results.push({ where: `NOT (${where})`, params });
      return;
    }

    if (filter.operation !== "and" && filter.operation !== "or") {
      throw new FilterCompileError(`Unknown filter operation: ${String(filter.operation)}`);
    }

    // Logical filter (AND/OR)
    const subParts: SQLPart[] = [];
    for (const condition of filter.conditions) {
      buildFilterSQL(condition, subParts, strict);
    }

    if (subParts.length === 0) return;

    const operator = filter.operation === "and" ? " AND " : " OR ";
    const where = subParts.map((p) => `(${p.where})`).join(operator);
    const params = subParts.flatMap((p) => p.params);
    results.push({ where, params });
    return;
  }

  // Filter condition - one or more field constraints, all of which must hold.
  // They compile to one part: pushed separately, an enclosing `or` would join
  // them with OR and `{ a, b }` would match `a` alone.
  const fieldParts: SQLPart[] = [];
  for (const [key, constraint] of Object.entries(filter)) {
    if (!filterableFields.has(key)) {
      throw new FilterCompileError(`Unknown filter field: ${key}`);
    }

    if (constraint === undefined) {
      // No constraint on this field
      continue;
    }

    // Refused, not dropped: a dropped clause widens the result. A caller's
    // pattern would run once per row on a database worker that nothing can
    // interrupt, and some short patterns take minutes on one file name.
    if (constraint && typeof constraint === "object" && "regex" in constraint) {
      throw new FilterCompileError("regex matching is not supported; use glob or includes");
    }

    const sql = constraintToSQL(key as FilterField, constraint);
    if (sql === UNCONSTRAINED) continue;
    if (sql) {
      fieldParts.push(sql);
    } else if (strict) {
      throw new FilterCompileError(`Can't compile the ${key} filter`);
    }
  }
  if (fieldParts.length === 1) results.push(fieldParts[0]);
  else if (fieldParts.length > 1) {
    results.push({
      where: fieldParts.map((part) => part.where).join(" AND "),
      params: fieldParts.flatMap((part) => part.params),
    });
  }
};

/**
 * Files whose stored embedding in `column` is at least `minSimilarity` cosine
 * from the constraint's query vector, among files matching `mediaCondition`.
 */
const embeddingSimilaritySQL = (
  constraint: unknown,
  column: "imageEmbedding" | "audioEmbedding",
  mediaCondition: string,
): SQLPart | null => {
  if (
    !constraint ||
    typeof constraint !== "object" ||
    !("queryVector" in constraint) ||
    !("minSimilarity" in constraint) ||
    !Array.isArray(constraint.queryVector)
  ) {
    return null;
  }

  const queryVector = Float32Array.from(
    constraint.queryVector.filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    ),
  );
  if (queryVector.length === 0 || !Number.isFinite(constraint.minSimilarity)) {
    return null;
  }

  const encoded = encodeEmbedding(queryVector);
  if (!encoded) return null;

  return {
    where: `${mediaCondition} AND EXISTS (
           SELECT 1 FROM fileEmbeddings fe
           WHERE fe.folder = files.folder AND fe.fileName = files.fileName
             AND fe.${column} IS NOT NULL
             AND cosine_similarity_i8(fe.${column}, ?) >= ?
         )`,
    params: [encoded, constraint.minSimilarity],
  };
};

const constraintToSQL = (
  field: FilterField,
  constraint: FilterCondition[FilterField],
): SQLPart | typeof UNCONSTRAINED | null => {
  const fieldName = String(field);

  // On a column, null means IS NULL (below); on a derived field it means "not set".
  if (constraint === null && fieldName !== "relativePath" && derivedFields.has(fieldName)) {
    return UNCONSTRAINED;
  }

  if (faceFields.has(fieldName)) {
    return faceFieldToSQL(fieldName, constraint);
  }

  if (fieldName === "semanticImage") {
    // Vectors live in fileEmbeddings, so the predicate reaches them through a
    // correlated EXISTS on the primary key rather than reading a column of
    // `files`. Every call site embeds this fragment into an unaliased
    // `FROM files`, which is what makes `files.folder` resolvable here.
    return embeddingSimilaritySQL(constraint, "imageEmbedding", "mimeType LIKE 'image/%'");
  }

  if (fieldName === "semanticAudio") {
    return embeddingSimilaritySQL(
      constraint,
      "audioEmbedding",
      "(((mimeType LIKE 'video/%' AND audioCodec IS NOT NULL) OR mimeType LIKE 'audio/%'))",
    );
  }

  if (fieldName === "transcriptSearch") {
    if (typeof constraint === "string") {
      return stringSearchToSQL("audioTranscript", { includes: constraint });
    }

    if (
      constraint &&
      typeof constraint === "object" &&
      ("includes" in constraint ||
        "glob" in constraint ||
        "startsWith" in constraint ||
        "notStartsWith" in constraint)
    ) {
      return stringSearchToSQL(
        "audioTranscript",
        constraint as {
          includes?: string;
          glob?: string;
          startsWith?: string;
          notStartsWith?: string;
        },
      );
    }

    return null;
  }

  const sqlField = fieldName === "relativePath" ? "(folder || fileName)" : fieldName;
  const isStringArrayJsonField = stringArrayJsonFields.has(fieldName);

  // null means field must be NULL
  if (constraint === null) {
    return {
      where: `${sqlField} IS NULL`,
      params: [],
    };
  }

  if (typeof constraint === "string") {
    if (isStringArrayJsonField) {
      return {
        where: `EXISTS (SELECT 1 FROM json_each(${fieldName}) WHERE value = ?)`,
        params: [constraint],
      };
    }
    // Exact match
    return {
      where: `${sqlField} = ?`,
      params: [constraint],
    };
  }

  if (typeof constraint === "number") {
    // Exact match
    return {
      where: `${sqlField} = ?`,
      params: [constraint],
    };
  }

  if (typeof constraint === "boolean") {
    // Boolean match
    return {
      where: `${sqlField} = ?`,
      params: [constraint ? 1 : 0],
    };
  }

  if (constraint instanceof Date) {
    // Exact date match (as timestamp)
    return {
      where: `${sqlField} = ?`,
      params: [constraint.getTime()],
    };
  }

  if (Array.isArray(constraint)) {
    // Array of values - could be strings or numbers
    if (constraint.length === 0) {
      return { where: "1 = 0", params: [] };
    }

    // Check if array contains strings (for glob matching) or primitives
    if (typeof constraint[0] === "string") {
      if (isStringArrayJsonField) {
        const allValuesMustMatch = constraint
          .map(() => `EXISTS (SELECT 1 FROM json_each(${fieldName}) WHERE value = ?)`)
          .join(" AND ");
        return {
          where: allValuesMustMatch,
          params: constraint,
        };
      }
      // A list of exact files (a selection share link is one). Matched as
      // (folder, fileName) pairs, so the unique path index answers it: the
      // `(folder || fileName) = ? OR …` chain below scans every row per term,
      // and past ~1000 terms exceeds SQLite's expression-depth limit.
      if (fieldName === "relativePath") {
        const pairs = (constraint as string[]).map(splitPath);
        return {
          where: `(folder, fileName) IN (VALUES ${pairs.map(() => "(?, ?)").join(", ")})`,
          params: pairs.flatMap(({ folder, fileName }) => [folder, fileName]),
        };
      }
      // Multiple string constraints
      const conditions = constraint.map(() => {
        // For now, treat as exact matches. Could be enhanced for glob
        return `${sqlField} = ?`;
      });
      return {
        where: `(${conditions.join(" OR ")})`,
        params: constraint, // NOTE: Should this be string[] if multiple conditions??
      };
    }

    // Number array - IN clause
    const placeholders = constraint.map(() => "?").join(", ");
    return {
      where: `${sqlField} IN (${placeholders})`,
      params: constraint,
    };
  }

  if (typeof constraint === "object" && constraint !== null) {
    // Could be Range, StringSearch, or complex object

    // Check for Range (has min/max)
    if ("min" in constraint || "max" in constraint) {
      return rangeToSQL(sqlField, constraint);
    }

    // Check for StringSearch (has includes, glob, startsWith, notStartsWith)
    if (
      "includes" in constraint ||
      "glob" in constraint ||
      "startsWith" in constraint ||
      "notStartsWith" in constraint
    ) {
      return stringSearchToSQL(sqlField, constraint, isStringArrayJsonField);
    }

    if (
      fieldName === "folder" &&
      typeof constraint === "object" &&
      constraint !== null &&
      "folder" in constraint
    ) {
      const folderConstraint = constraint;
      const normalizedFolder = normalizeFolderPath(folderConstraint.folder);

      if (folderConstraint.recursive) {
        if (normalizedFolder === "/") {
          return UNCONSTRAINED;
        }
        return folderSubtreeSQL("folder", normalizedFolder);
      }

      return {
        where: `folder = ?`,
        params: [normalizedFolder],
      };
    }

    // Complex nested object - not directly supported
    return null;
  }

  return null;
};

const rangeToSQL = (field: string, range: Range<number | Date>): SQLPart => {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (range.min !== undefined) {
    conditions.push(`${field} >= ?`);
    params.push(range.min instanceof Date ? range.min.getTime() : range.min);
  }

  if (range.max !== undefined) {
    conditions.push(`${field} <= ?`);
    params.push(range.max instanceof Date ? range.max.getTime() : range.max);
  }

  return {
    where: conditions.join(" AND "),
    params,
  };
};

const stringSearchToSQL = (
  field: string,
  search: {
    includes?: string;
    glob?: string;
    startsWith?: string;
    notStartsWith?: string;
  },
  isStringArrayJsonField = false,
): SQLPart | typeof UNCONSTRAINED => {
  if (search.startsWith) {
    const likePrefix = `${escapeLikeLiteral(search.startsWith)}%`;
    if (isStringArrayJsonField) {
      return {
        where: `EXISTS (SELECT 1 FROM json_each(${field}) WHERE value LIKE ? ESCAPE '\\')`,
        params: [likePrefix],
      };
    }
    return {
      where: `${field} LIKE ? ESCAPE '\\'`,
      params: [likePrefix],
    };
  }

  if (search.notStartsWith) {
    const likePrefix = `${escapeLikeLiteral(search.notStartsWith)}%`;
    if (isStringArrayJsonField) {
      return {
        where: `NOT EXISTS (SELECT 1 FROM json_each(${field}) WHERE value LIKE ? ESCAPE '\\')`,
        params: [likePrefix],
      };
    }
    return {
      where: `${field} NOT LIKE ? ESCAPE '\\'`,
      params: [likePrefix],
    };
  }

  if (search.includes) {
    if (isStringArrayJsonField) {
      return {
        where: `EXISTS (SELECT 1 FROM json_each(${field}) WHERE value LIKE ? ESCAPE '\\')`,
        params: [`%${escapeLikeLiteral(search.includes)}%`],
      };
    }
    return {
      where: `${field} LIKE ? ESCAPE '\\'`,
      params: [`%${escapeLikeLiteral(search.includes)}%`],
    };
  }

  if (search.glob) {
    const likePattern = globToLike(search.glob);
    if (isStringArrayJsonField) {
      return {
        where: `EXISTS (SELECT 1 FROM json_each(${field}) WHERE value LIKE ?)`,
        params: [likePattern],
      };
    }
    return {
      where: `${field} LIKE ?`,
      params: [likePattern],
    };
  }

  return UNCONSTRAINED;
};

const globToLike = (glob: string): string => {
  // Convert glob pattern to SQL LIKE pattern
  // ? -> _ (single char), * -> % (any chars)
  return glob.replace(/\*/g, "%").replace(/\?/g, "_");
};

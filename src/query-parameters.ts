import { MAX_IDENTIFIER_LENGTH, QUERY } from "./constants.ts";

export type QuerySchemaBuilder<Schema> = {
  String(options: { minLength: number; maxLength: number }): Schema;
  Integer(options: { minimum: number; maximum: number }): Schema;
  Object(
    fields: Record<string, Schema>,
    options: { additionalProperties: false },
  ): Schema;
  Union(variants: Schema[]): Schema;
  Literal(value: string): Schema;
  Optional(schema: Schema): Schema;
};

export function queryFields<Schema>(
  type: Pick<
    QuerySchemaBuilder<Schema>,
    "String" | "Integer" | "Object" | "Optional"
  >,
  mode: Schema,
) {
  const id = type.String({ minLength: 1, maxLength: MAX_IDENTIFIER_LENGTH });
  const context = type.Optional(
    type.Integer({ minimum: 0, maximum: QUERY.maxContext }),
  );
  return {
    mode,
    text: type.Optional(
      type.String({ minLength: 1, maxLength: QUERY.maxTextLength }),
    ),
    limit: type.Optional(type.Integer({ minimum: 1, maximum: QUERY.maxHits })),
    ref: type.Optional(
      type.Object(
        { project: id, scope: id, harness: id, sessionId: id, messageId: id },
        { additionalProperties: false },
      ),
    ),
    before: context,
    after: context,
  };
}

export function queryParameters<Schema>(
  type: QuerySchemaBuilder<Schema>,
): Schema {
  const mode = type.Union(QUERY.modes.map((value) => type.Literal(value)));
  return type.Object(queryFields(type, mode), { additionalProperties: false });
}

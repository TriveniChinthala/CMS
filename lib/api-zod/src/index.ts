export * from "./generated/api";
// Operations mixing a path param with a query param get the same
// `<OperationId>Params` name from both the zod-schema output (a const,
// in generated/api) and this split TS-type output (a type) -- flatly
// re-exporting both hits TS2308 regardless of value/type namespace, so
// this half is exposed under a namespace instead of flattened.
export * as GeneratedTypes from "./generated/types";

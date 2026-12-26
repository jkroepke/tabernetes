// stringify of node:querystring: an array is the same key several times.
export default {
  stringify: (query) => new URLSearchParams(Object.entries(query).flatMap(([key, value]) => [value ?? ""].flat().map((v) => [key, v]))).toString(),
};

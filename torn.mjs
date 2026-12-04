export class TornApiError extends Error {
  constructor(
    code,
    httpStatus = null,
  ) {
    super(
      code === null
        ? "Torn API temporarily unavailable"
        : `Torn API rejected request (code ${code})`,
    );
    this.code = code;
    this.httpStatus = httpStatus;
  }
}
export async function tornGet(
  path,
  apiKey,
  fetcher = fetch,
) {
  if (!path.startsWith("/") || path.startsWith("//"))
    throw new Error("Invalid Torn path");
  const response = await fetcher(`https://api.torn.com/v2${path}`, {
    headers: { Authorization: `ApiKey ${apiKey}` },
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!response.ok) throw new TornApiError(null, response.status);
  const data = await response.json();
  if (data.error)
    throw new TornApiError(
      Number.isInteger(data.error.code) ? data.error.code : null,
    );
  return data;
}

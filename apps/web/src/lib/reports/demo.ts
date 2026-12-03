import vectors from "../../../../../schemas/reports/vectors.json";
import { isAuthorizationRequest } from "./envelopes";
import { verifyStream } from "./stream";

export async function demoReports() {
  const [authorization] = vectors.authorizations.map((entry) => entry.request);
  if (!isAuthorizationRequest(authorization)) throw new Error("The demo authorization is malformed.");
  const { vault, operator } = authorization.authorization;
  const fixtures = vectors.reports.map(({ request }) => ({
    ...request, receivedAt: Number(request.report.issuedAt),
    authorization: { authorization: authorization.authorization, signature: authorization.signature },
  }));
  const altered = {
    ...fixtures[0], payloadBase64: vectors.negative.find((v) => v.name === "report-altered-payload")!.reportRequest!.payloadBase64,
  };
  return verifyStream(
    [fixtures[0], fixtures[1], altered, fixtures[2]], authorization,
    { vault, operator, chainId: authorization.chainId, grantId: 1n }, BigInt(fixtures[2].receivedAt) + 73n * 60n, true,
  );
}

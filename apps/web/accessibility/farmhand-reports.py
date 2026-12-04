"""Browser test of the signed Farmhand reports, built from the published EIP-712 vectors.

The test builds accessibility/reports, a test-only page that mounts the app's real ActivityList. A local stub server
serves that page and canonical indexer responses made from schemas/reports/vectors.json. The vault's getGrant read
is answered in the browser. Each scenario then checks what the reports section and the proof dialog render.
Run it from apps/web after `pnpm install`, with Node on PATH, Python Playwright and Chromium:

  python3 -I accessibility/farmhand-reports.py
"""
import json
import os
import re
import subprocess
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

WEB = Path(__file__).resolve().parent.parent
VECTORS = json.loads((WEB.parent.parent / "schemas/reports/vectors.json").read_text())
PAGE = Path(os.environ.get("FF_REPORTS_PAGE", "/tmp/ff-ui-refine/farmhand-reports-page")).resolve()
OUT = Path(os.environ.get("FF_REPORTS_SCREENSHOTS", "/tmp/ff-ui-refine/farmhand-reports"))
RPC = "https://mainnet.base.org"
VERIFIED = "Verified by the Farmhand’s key"
NO_REPORTER = "This Farmhand has not authorized a reporter yet."

AUTHORIZE = VECTORS["authorizations"][0]["request"]
REVOKE = VECTORS["authorizations"][1]["request"]
REPORTS = {vector["name"]: vector for vector in VECTORS["reports"]}
NEGATIVE = {vector["name"]: vector for vector in VECTORS["negative"]}
OPERATOR = VECTORS["accounts"][0]["address"]
REPORTER = VECTORS["accounts"][1]["address"]
DECISION_PAYLOAD = json.loads(REPORTS["report-decision"]["payload"])
CONTEXT_PAYLOAD = json.loads(REPORTS["report-execution-context"]["payload"])
HOLD = REPORTS["report-hold"]
HOLD_AT = int(HOLD["request"]["report"]["issuedAt"])


def record(request):
    """A served report record, as in schemas/reports/envelopes/report-record.v1.schema.json."""
    return {**request, "receivedAt": int(request["report"]["issuedAt"]) + 2,
            "authorization": {"authorization": AUTHORIZE["authorization"], "signature": AUTHORIZE["signature"]}}


DECISION, CONTEXT, HOLD_RECORD = (record(REPORTS[name]["request"])
                                  for name in ["report-decision", "report-execution-context", "report-hold"])
TAMPERED = record(NEGATIVE["report-altered-payload"]["reportRequest"])
WRONG_SIGNER = record(NEGATIVE["report-signed-by-operator"]["reportRequest"])
STREAM = [DECISION, CONTEXT, HOLD_RECORD]

# name: (served records, current authorization or None for the indexer's 404, browser clock in Unix seconds)
SCENARIOS = {
    "verified": (STREAM, AUTHORIZE, HOLD_AT + 60),
    "stale": (STREAM, AUTHORIZE, HOLD_AT + 2 * 3600),
    "failed": ([TAMPERED, WRONG_SIGNER], AUTHORIZE, HOLD_AT + 60),
    "revoked": (STREAM, REVOKE, HOLD_AT + 60),
    "pages": ([TAMPERED] * 20 + STREAM, AUTHORIZE, HOLD_AT + 60),
    "no-reporter-with-reports": (STREAM, None, HOLD_AT + 60),
    "no-reporter-without-reports": ([], None, HOLD_AT + 60),
}

FIXTURE = {
    "vault": VECTORS["vault"], "owner": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", "operator": OPERATOR,
    "adapter": "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0",
    "tokenIn": DECISION_PAYLOAD["assetIn"], "tokenOut": DECISION_PAYLOAD["assetOut"],
    "executed": {
        "transactionHash": CONTEXT_PAYLOAD["txHash"], "blockNumber": "100",
        "amountIn": DECISION_PAYLOAD["amountIn"], "amountOut": CONTEXT_PAYLOAD["simulatedAmountOut"],
        "minAmountOut": DECISION_PAYLOAD["minAmountOut"], "routeHash": DECISION_PAYLOAD["routeHash"],
    },
}


class Stub(BaseHTTPRequestHandler):
    """Serves the built page and a canonical indexer for each scenario under /indexer/<scenario>/."""
    seen = []

    def log_message(self, *_):
        pass

    def send(self, status, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        parts = url.path.strip("/").split("/")
        if parts[0] == "fixture" and len(parts) == 2:
            return self.send(200, FIXTURE)
        if parts[0] == "indexer" and len(parts) > 2 and parts[1] in SCENARIOS:
            Stub.seen.append((parts[1], "/" + "/".join(parts[2:]), url.query))
            return self.indexer(SCENARIOS[parts[1]], parts[2:], parse_qs(url.query))
        file = (PAGE / (url.path.lstrip("/") or "index.html")).resolve()
        if file.is_relative_to(PAGE) and file.is_file():
            kinds = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".webp": "image/webp",
                     ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2"}
            return self.send(200, file.read_bytes(), kinds.get(file.suffix, "application/octet-stream"))
        self.send(404, {"error": "not-found"})

    def indexer(self, scenario, parts, query):
        records, authorization, _ = scenario
        if parts == ["v1", "status"]:
            return self.send(200, {"chainId": VECTORS["chainId"], "factory": "0x5FC8d32690cc91D4c39d9d3abcBD16989F875707",
                                   "startBlock": 1, "indexedBlock": 120, "vaults": 1})
        grant = ["v1", "vaults", VECTORS["vault"].lower(), "grants", "1"]
        if [part.lower() for part in parts[:5]] != grant:
            return self.send(404, {"error": "unknown-vault"})
        if parts[5:] == ["authorization"]:
            return self.send(200, authorization) if authorization else self.send(404, {"error": "no-authorization"})
        if parts[5:] == ["reports"]:
            offset, limit = int(query["offset"][0]), int(query["limit"][0])
            end = min(offset + limit, len(records))
            return self.send(200, {"items": records[offset:end], "total": len(records),
                                   "nextOffset": end if end < len(records) else None})
        self.send(404, {"error": "not-found"})


def word(value):
    return format(int(value, 16) if isinstance(value, str) else int(value), "064x")


GRANT_WORDS = "".join(word(value) for value in [
    OPERATOR, FIXTURE["adapter"], FIXTURE["tokenIn"], FIXTURE["tokenOut"], 25_000_000, 100_000_000, 25_000_000,
    1_830_000_000, 0, 4, 86_400, 0, 0,
])


def rpc_result(call):
    if call["method"] == "eth_chainId":
        return hex(VECTORS["chainId"])
    if call["method"] != "eth_call":
        raise AssertionError(f"Unexpected RPC method {call['method']}")
    target = call["params"][0]["to"].lower()
    if target == VECTORS["vault"].lower():
        return "0x" + GRANT_WORDS
    if target == "0xca11bde05977b3631167028862be2a173976ca11":
        # aggregate3 with one call returns [(true, getGrant result)].
        data = GRANT_WORDS
        return "0x" + word(32) + word(1) + word(32) + word(1) + word(64) + word(len(data) // 2) + data
    raise AssertionError(f"Unexpected eth_call to {target}")


def answer_rpc(route, calls):
    body = route.request.post_data_json
    batch = body if isinstance(body, list) else [body]
    calls.extend(call["method"] for call in batch)
    replies = [{"jsonrpc": "2.0", "id": call["id"], "result": rpc_result(call)} for call in batch]
    route.fulfill(status=200, content_type="application/json", body=json.dumps(replies if isinstance(body, list) else replies[0]))


def build_page():
    subprocess.run([str(WEB / "node_modules/.bin/vite"), "build", "--config", "accessibility/reports/vite.config.ts",
                    "--outDir", str(PAGE)], cwd=WEB, check=True)


def open_scenario(browser, origin, name):
    context = browser.new_context(viewport={"width": 1280, "height": 900}, reduced_motion="reduce")
    context.grant_permissions(["clipboard-read", "clipboard-write"], origin=origin)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    calls = []
    page.route(lambda url: url.startswith(RPC), lambda route: answer_rpc(route, calls))
    page.clock.set_fixed_time(datetime.fromtimestamp(SCENARIOS[name][2], timezone.utc))
    page.goto(f"{origin}/index.html?scenario={name}", wait_until="domcontentloaded")
    reports = page.get_by_role("region", name="Signed Farmhand reports")
    expect(reports).to_be_visible(timeout=20000)
    expect(reports.get_by_text("Checking report signatures")).to_have_count(0, timeout=20000)
    return context, page, reports, calls, errors


def entry(reports, title):
    return reports.get_by_role("listitem").filter(has=reports.page.get_by_text(title, exact=True))


def kv(dialog, key):
    label = dialog.page.locator("dt", has_text=re.compile(f"^{re.escape(key)}$"))
    return dialog.locator(".kv > div").filter(has=label).locator("dd")


def verified_report_renders_with_its_seal_and_execution_note(page, reports, calls):
    rows = reports.get_by_role("listitem")
    expect(rows).to_have_count(2)
    hold = entry(reports, "Farmhand held")
    expect(rows.first).to_contain_text("Farmhand held")
    expect(hold).to_contain_text("The market was closed.")
    expect(hold).to_contain_text("#3 · 2027-01-01 00:05:00 UTC")
    expect(hold.locator(".report-seal")).to_have_text(VERIFIED)
    decision = entry(reports, "Decision to buy NVDAc with USDC")
    expect(decision).to_contain_text("Farmhand reported a passing simulation.")
    expect(decision.locator(".report-seal")).to_have_text(VERIFIED)
    expect(reports.get_by_text("Not verified")).to_have_count(0)
    ledger = page.get_by_role("region", name="On-chain activity")
    note = ledger.locator(".report-execution")
    expect(note).to_contain_text("Farmhand’s execution note")
    expect(note.locator(".report-seal")).to_have_text(VERIFIED)
    expect(note.get_by_role("link", name="Decision #1")).to_have_attribute("href", "#farmhand-report-1")
    assert "eth_call" in calls, "The grant was not read before verification"


def proof_dialog_shows_signer_digest_and_payload_hash_and_copies_json(page, reports):
    opener = entry(reports, "Farmhand held").get_by_role("button", name="Show proof")
    opener.click()
    dialog = page.get_by_role("dialog", name="Signed report proof")
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text("Grant #1 · Sequence #3 · Chain 8453")
    expect(kv(dialog, "Verification")).to_have_text(VERIFIED)
    expect(kv(dialog, "Recovered reporter")).to_have_text(HOLD["signer"])
    expect(kv(dialog, "Report digest")).to_have_text(HOLD["digest"])
    expect(kv(dialog, "Signed payload hash")).to_have_text(HOLD["payloadHash"])
    expect(kv(dialog, "Computed payload hash")).to_have_text(HOLD["payloadHash"])
    expect(kv(dialog, "Recovered operator")).to_have_text(OPERATOR)
    expect(kv(dialog, "Authorization digest")).to_have_text(VECTORS["authorizations"][0]["digest"])
    dialog.get_by_role("button", name="Copy proof as JSON").click()
    expect(dialog.get_by_role("status")).to_have_text("Proof JSON copied.")
    copied = json.loads(page.evaluate("navigator.clipboard.readText()"))
    assert copied["record"] == HOLD_RECORD, "Copied record differs from the served record"
    verification = copied["verification"]
    assert verification["status"] == "verified", verification
    assert verification["report"]["signer"] == HOLD["signer"], verification
    assert verification["report"]["digest"] == HOLD["digest"], verification
    assert verification["computedPayloadHash"] == HOLD["payloadHash"], verification
    assert verification["authorization"]["signer"] == OPERATOR, verification
    page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)
    expect(opener).to_be_focused()


def stale_report_is_marked_stale(page, reports):
    hold = entry(reports, "Farmhand held")
    expect(hold.locator(".report-seal")).to_have_text("Stale")
    expect(hold).to_contain_text("2h old")
    expect(entry(reports, "Decision to buy NVDAc with USDC").locator(".report-seal")).to_have_text(VERIFIED)
    hold.get_by_role("button", name="Show proof").click()
    expect(kv(page.get_by_role("dialog", name="Signed report proof"), "Verification")).to_have_text(
        "Signature verified · report is stale")


def tampered_payload_and_wrong_signer_fail(page, reports):
    rows = reports.get_by_role("listitem")
    expect(rows).to_have_count(2)
    expect(rows.nth(0).locator(".report-seal")).to_have_text("Not verified: signing key did not match")
    expect(rows.nth(1).locator(".report-seal")).to_have_text("Not verified: payload does not match its signature")
    expect(reports.get_by_text("Report could not be verified", exact=True)).to_have_count(2)
    expect(reports.get_by_text(VERIFIED)).to_have_count(0)
    rows.nth(1).get_by_role("button", name="Show proof").click()
    dialog = page.get_by_role("dialog", name="Signed report proof")
    expect(kv(dialog, "Verification")).to_have_text("payload does not match its signature")
    expect(kv(dialog, "Signed payload hash")).to_have_text(TAMPERED["report"]["payloadHash"])
    expect(kv(dialog, "Computed payload hash")).not_to_have_text(TAMPERED["report"]["payloadHash"])
    page.keyboard.press("Escape")
    rows.nth(0).get_by_role("button", name="Show proof").click()
    expect(kv(dialog, "Recovered reporter")).to_have_text(NEGATIVE["report-signed-by-operator"]["recovered"])


def revoked_authorization_fails_every_report(page, reports):
    rows = reports.get_by_role("listitem")
    expect(rows).to_have_count(3)
    expect(reports.locator(".report-seal")).to_have_text(
        ["Not verified: reporter authorization is missing, changed, or revoked"] * 3)
    expect(page.get_by_role("region", name="On-chain activity").locator(".report-execution")).to_have_count(0)


def reports_page_across_more_than_one_page(page, reports):
    rows = reports.get_by_role("listitem")
    expect(rows).to_have_count(19)
    expect(entry(reports, "Decision to buy NVDAc with USDC").locator(".report-seal")).to_have_text(VERIFIED)
    expect(entry(reports, "Farmhand held").locator(".report-seal")).to_have_text(VERIFIED)
    expect(reports.get_by_text("Report could not be verified", exact=True)).to_have_count(17)
    pages = reports.get_by_role("navigation", name="Report pages")
    expect(pages.get_by_role("button")).to_have_text(["Older reports"])
    pages.get_by_role("button", name="Older reports").click()
    expect(rows).to_have_count(3)
    expect(reports.get_by_text("Report could not be verified", exact=True)).to_have_count(3)
    expect(reports.get_by_text(VERIFIED)).to_have_count(0)
    expect(reports.get_by_role("heading", name="Signed Farmhand reports")).to_be_focused()
    expect(pages.get_by_role("button")).to_have_text(["Newer reports", "Latest reports"])
    assert ("pages", "/v1/vaults/" + VECTORS["vault"] + "/grants/1/reports", "offset=0&limit=3") in Stub.seen, Stub.seen
    pages.get_by_role("button", name="Latest reports").click()
    expect(rows).to_have_count(19)
    expect(entry(reports, "Farmhand held").locator(".report-seal")).to_have_text(VERIFIED)


def missing_reporter_shows_one_notice(page, reports, calls):
    expect(reports.get_by_text(NO_REPORTER, exact=True)).to_be_visible()
    expect(reports.get_by_role("listitem")).to_have_count(0)
    expect(reports.get_by_text("Report could not be verified")).to_have_count(0)
    expect(reports.get_by_text("No signed reports for this grant.")).to_have_count(0)
    assert "eth_call" not in calls, "Reports were verified without a reporter authorization"


CHECKS = {
    "verified": [verified_report_renders_with_its_seal_and_execution_note, proof_dialog_shows_signer_digest_and_payload_hash_and_copies_json],
    "stale": [stale_report_is_marked_stale],
    "failed": [tampered_payload_and_wrong_signer_fail],
    "revoked": [revoked_authorization_fails_every_report],
    "pages": [reports_page_across_more_than_one_page],
    "no-reporter-with-reports": [missing_reporter_shows_one_notice],
    "no-reporter-without-reports": [missing_reporter_shows_one_notice],
}


def main():
    if not os.environ.get("FF_REPORTS_SKIP_BUILD"):
        build_page()
    OUT.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f"http://127.0.0.1:{server.server_address[1]}"
    passed = 0
    try:
        with sync_playwright() as runner:
            browser = runner.chromium.launch()
            for name, checks in CHECKS.items():
                context, page, reports, calls, errors = open_scenario(browser, origin, name)
                try:
                    for check in checks:
                        args = {"page": page, "reports": reports, "calls": calls}
                        check(**{key: args[key] for key in check.__code__.co_varnames[:check.__code__.co_argcount]})
                        passed += 1
                        print(f"PASS {name}: {check.__name__}", flush=True)
                    assert not errors, errors
                    page.screenshot(path=OUT / f"{name}.png", full_page=True, animations="disabled")
                except Exception:
                    page.screenshot(path=OUT / f"{name}-failure.png", full_page=True)
                    print(page.locator("main").inner_text()[:2000], flush=True)
                    raise
                finally:
                    context.close()
            browser.close()
    finally:
        server.shutdown()
    print(f"{passed} passed", flush=True)


if __name__ == "__main__":
    main()

"""Read-only browser smoke against the public testnets. Run with Python Playwright and cast."""
import json
import os
import re
import subprocess
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

APP = os.environ.get("FF_PREVIEW", "http://127.0.0.1:3436")
CAST = os.environ.get("CAST", "cast")
OUT = Path(os.environ.get("FF_TESTNET_SCREENSHOTS", "/tmp/ff-ui-refine/live-testnet"))
OWNER = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9"
VAULT = "0xC27EE903d5DBa3BB844A3aA15F303231ED9A1272"
HEDERA_RPC = "https://testnet.hashio.io/api"
BASE_RPC = "https://base-sepolia-rpc.publicnode.com"
BASE_FACTORY = "0x725Ac6355fA3D7D0A722f2b32021916a16837B16"
RPCS = {84532: BASE_RPC, 296: HEDERA_RPC}
SIGNING = ["eth_sign", "personal_sign", "eth_signTypedData_v4", "eth_sendTransaction", "eth_sendRawTransaction", "wallet_sendCalls"]


def cast(rpc, *args):
    return subprocess.check_output([CAST, *args, "--rpc-url", rpc], text=True, timeout=30)


def call(rpc, contract, signature, *args):
    return json.loads(cast(rpc, "call", "--json", contract, signature, *args))[0]


def hedera_evidence():
    operator, adapter, stable, bitcoin, cap, budget, spent, expiry, revoked, maximum, window, _, _ = call(
        HEDERA_RPC, VAULT,
        "getGrant(uint256)((address,address,address,address,uint128,uint128,uint128,uint64,bool,uint32,uint32,uint64,uint32))",
        "1",
    )
    assert call(HEDERA_RPC, VAULT, "owner()(address)").lower() == OWNER.lower()
    balances = [
        Decimal(call(HEDERA_RPC, token, "balanceOf(address)(uint256)", VAULT)) / 10**decimals
        for token, decimals in [(stable, 6), (bitcoin, 8)]
    ]
    executed = []
    latest = int(cast(HEDERA_RPC, "block-number"))
    for block in range(43891162, latest + 1, 10000):
        executed.extend(json.loads(cast(
            HEDERA_RPC, "logs", "--json", "--from-block", str(block), "--to-block", str(min(block + 9999, latest)),
            "--address", VAULT, "Executed(uint256 indexed grantId,address indexed operator,address tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,uint256 minAmountOut,bytes32 routeHash)",
        ) or "[]"))
    assert executed, "Expected the vault’s on-chain execution"
    return {"operator": operator, "adapter": adapter, "cap": cap, "budget": budget, "spent": spent, "expiry": expiry,
            "maximum": maximum, "window": window, "revoked": revoked, "balances": balances,
            "execution": executed[0]["transactionHash"]}


def base_owned_farms():
    latest = int(cast(BASE_RPC, "block-number"))
    vaults = set()
    for block in range(67025697, latest + 1, 20000):
        events = json.loads(cast(BASE_RPC, "logs", "--json", "--from-block", str(block), "--to-block", str(min(block + 19999, latest)),
                                 "--address", BASE_FACTORY, "VaultCreated(address indexed owner,address indexed vault)") or "[]")
        for event in events:
            vault = "0x" + event["topics"][2][-40:]
            if call(BASE_RPC, vault, "owner()(address)").lower() == OWNER.lower():
                vaults.add(vault)
    return sorted(vaults)


def wallet_script():
    return """
(() => {
  const account = __ACCOUNT__;
  const rpcs = __RPCS__;
  const allowed = new Set(["eth_blockNumber", "eth_getBalance", "eth_getBlockByHash", "eth_getBlockByNumber",
    "eth_getCode", "eth_getLogs", "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_call"]);
  const listeners = new Map();
  let chain = Number(sessionStorage.getItem("ff-smoke-chain")) || 84532;
  let id = 0;
  const chainHex = () => "0x" + chain.toString(16);
  const wallet = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    removeListener(event, fn) { listeners.get(event)?.delete(fn); },
    async request({ method, params }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
      if (method === "eth_chainId") return chainHex();
      if (method === "net_version") return String(chain);
      if (method === "wallet_requestPermissions") {
        return [{ parentCapability: "eth_accounts", caveats: [{ type: "restrictReturnedAccounts", value: [account] }] }];
      }
      if (method === "wallet_switchEthereumChain" && rpcs[Number(params?.[0]?.chainId)]) {
        chain = Number(params[0].chainId);
        sessionStorage.setItem("ff-smoke-chain", String(chain));
        listeners.get("chainChanged")?.forEach((fn) => fn(chainHex()));
        return null;
      }
      if (!allowed.has(method)) throw Object.assign(new Error("Read-only smoke wallet refuses " + method), { code: 4200 });
      const response = await fetch(rpcs[chain], {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params || [] }),
      });
      const payload = await response.json();
      if (payload.error) throw Object.assign(new Error(payload.error.message), payload.error);
      return payload.result;
    },
  };
  window.ethereum = wallet;
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", {
    detail: Object.freeze({ info: { uuid: "c975c73b-3b71-4cb1-beb6-f89aab66fa42", name: "Read-only test wallet",
      icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E", rdns: "test.frogfarm.watch" }, provider: wallet }),
  }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
})();
""".replace("__ACCOUNT__", json.dumps(OWNER)).replace("__RPCS__", json.dumps(RPCS))


def compact(address):
    return address[:6] + "…" + address[-4:]


def amount(value):
    text = format(value, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def screenshot(page, size, name):
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), f"Page overflows at {size}: {page.url}"
    page.evaluate("window.scrollTo(0, 0)")
    page.screenshot(path=OUT / f"{size}-{name}.png", full_page=True, animations="disabled")


def smoke(page, size, evidence, base_vaults):
    page.goto(APP, wait_until="domcontentloaded")
    expect(page.get_by_role("radio", name="Base Sepolia")).to_be_checked()
    screenshot(page, size, "landing")
    page.goto(APP + "/connect", wait_until="domcontentloaded")
    connect = page.get_by_role("button", name="Connect Read-only test wallet")
    connected = page.get_by_text("CONNECTED OWNER", exact=True)
    expect(connect.or_(connected)).to_be_visible(timeout=20000)
    if connect.is_visible():
        connect.click()
    expect(connected).to_be_visible()
    denied = page.evaluate("""async (methods) =>
      Promise.all(methods.map((method) => window.ethereum.request({method}).then(() => false, (e) => e.code === 4200)))""", SIGNING)
    assert all(denied), "A signing method escaped the provider allowlist"
    wait_for_chain(page, "0x14a34")
    page.get_by_role("radio", name=re.compile("Hedera testnet", re.I)).press("Space")
    wait_for_chain(page, "0x128")
    assert int(page.evaluate("ethereum.request({method:'eth_blockNumber'})"), 16) > 43891162
    expect(page.get_by_text(re.compile(r"^[1-9][0-9]* farms? on Hedera testnet$"))).to_be_visible(timeout=90000)
    page.get_by_role("link", name="Open the farm map").click()
    expect(page.get_by_text(compact(VAULT), exact=True).first).to_be_visible(timeout=90000)
    expect(page.get_by_role("article", name="Grant #1")).to_be_visible(timeout=90000)
    expect(page.locator(".ws-journal").get_by_text("Grant #1 revoked", exact=True)).to_be_visible(timeout=90000)
    screenshot(page, size, "hedera-farm")

    page.get_by_role("link", name=re.compile("Inspect vault|Vault detail|Open vault|View vault", re.I)).first.click()
    expect(page.get_by_role("heading", name=compact(VAULT))).to_be_visible(timeout=90000)
    balances = page.get_by_role("region", name="Balances")
    for balance, symbol in zip(evidence["balances"], ["tUSDC", "tWBTC"]):
        expect(balances.get_by_role("cell", name=f"{amount(balance)} {symbol}", exact=True)).to_be_visible()
    screenshot(page, size, "hedera-balances")
    page.get_by_role("tab", name="Permissions").click()
    grant = page.get_by_role("article", name="Grant #1")
    expect(grant).to_be_visible()
    grant.get_by_text("Grant details", exact=True).click()
    details = grant.locator("details[open]")
    for raw in (evidence["cap"], evidence["budget"], evidence["spent"]):
        expect(details.get_by_text(f"{amount(Decimal(raw) / 10**6)} tUSDC", exact=True)).to_be_visible()
    rate = f'{evidence["maximum"]} per {evidence["window"] // 3600}h window'
    expect(details.get_by_text(rate, exact=True)).to_be_visible()
    expiry = datetime.fromtimestamp(evidence["expiry"], timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    expect(details.get_by_text(re.compile(re.escape(expiry)))).to_be_visible()
    expect(details.get_by_text(compact(evidence["operator"]), exact=True)).to_be_visible()
    assert evidence["revoked"]
    expect(grant.get_by_text("Revoked", exact=True).first).to_be_visible()
    screenshot(page, size, "hedera-permit")

    page.goto(APP + "/activity", wait_until="domcontentloaded")
    expect(page.get_by_text("Reports not connected", exact=True)).to_be_visible(timeout=90000)
    ledger = page.get_by_role("region", name="On-chain activity")
    trade = ledger.get_by_role("button", name=re.compile("Executed"))
    expect(trade.first).to_be_visible(timeout=90000)
    expect(ledger.get_by_text("GrantRevoked", exact=True)).to_be_visible()
    screenshot(page, size, "hedera-activity")
    trade.first.click()
    receipt = page.get_by_role("dialog")
    expect(receipt.get_by_text(evidence["execution"], exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    expect(trade.first).to_be_focused()

    pick_network(page, "84532")
    wait_for_chain(page, "0x14a34")
    assert int(page.evaluate("ethereum.request({method:'eth_blockNumber'})"), 16) > 67025697
    page.goto(APP + "/farm", wait_until="domcontentloaded")
    if base_vaults:
        for vault in base_vaults:
            expect(page.get_by_text(re.compile(re.escape(compact(vault)), re.I)).first).to_be_visible(timeout=90000)
    else:
        expect(page.get_by_role("heading", name="Plant your first farm")).to_be_visible(timeout=90000)
    screenshot(page, size, "base-sepolia-farm")
    for chain, name in [("8453", "Base"), ("295", "Hedera mainnet")]:
        pick_network(page, chain)
        expect(page.get_by_role("heading", name=f"Not deployed on {name} yet")).to_be_visible()
        wait_for_chain(page, "0x14a34")
        assert page.get_by_role("link", name="Plant your first farm").count() == 0
        assert page.get_by_role("link", name="Withdraw", exact=True).count() == 0
    screenshot(page, size, "hedera-mainnet")


def pick_network(page, chain):
    picker = page.get_by_role("combobox", name="Network")
    if picker.is_visible():
        picker.select_option(chain)
    else:
        page.get_by_role("button", name="Open navigation").click()
        page.get_by_role("complementary", name="App navigation").get_by_role("combobox", name="Network").select_option(chain)
        page.get_by_role("button", name="Close navigation").click()


def wait_for_chain(page, chain):
    page.wait_for_function("async (chain) => await ethereum.request({method:'eth_chainId'}) === chain", arg=chain)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    evidence = hedera_evidence()
    base_vaults = base_owned_farms()
    (OUT / "chain-comparison.json").write_text(json.dumps({"hedera": evidence, "baseOwnerVaults": base_vaults}, default=str, indent=2) + "\n")
    with sync_playwright() as runner:
        browser = runner.chromium.launch()
        for width, height in [(1440, 900), (1512, 982), (390, 844)]:
            size = f"{width}x{height}"
            page = browser.new_page(viewport={"width": width, "height": height}, reduced_motion="reduce")
            page.add_init_script(wallet_script())
            try:
                smoke(page, size, evidence, base_vaults)
                print(f"PASS {size} Hedera discovery, balances, permit and activity; Base Sepolia; both mainnets; signing refusal", flush=True)
            except Exception:
                page.screenshot(path=OUT / f"{size}-failure.png", full_page=True)
                print(page.locator("main").inner_text()[:1800], flush=True)
                raise
            finally:
                page.close()
        browser.close()


if __name__ == "__main__":
    main()

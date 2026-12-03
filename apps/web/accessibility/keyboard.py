"""Keyboard-only demo approval smoke. Requires Python Playwright and a running demo build."""
import os
import re
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("FF_PREVIEW", "http://127.0.0.1:3431")
OUT = Path(os.environ.get("FF_KEYBOARD_SCREENSHOTS", "/tmp/ff-ui-refine/keyboard"))
OUT.mkdir(parents=True, exist_ok=True)


def tab_to(page, target, reverse=False):
    for _ in range(150):
        if target.evaluate("el => document.activeElement === el"):
            return
        page.keyboard.press("Shift+Tab" if reverse else "Tab")
    raise AssertionError(f"Keyboard could not reach {target}")


def activate(page, target, reverse=False, key="Enter"):
    tab_to(page, target, reverse)
    page.keyboard.press(key)


def type_in(page, target, text):
    tab_to(page, target)
    page.keyboard.press("ControlOrMeta+A")
    page.keyboard.type(text)


def image(page, size, name):
    page.screenshot(path=OUT / f"{size}-{name}.png", animations="disabled")


def skip_check(page, size):
    page.goto(BASE + "/permissions", wait_until="networkidle")
    page.keyboard.press("Tab")
    skip = page.get_by_role("link", name="Skip to content")
    expect(skip).to_be_focused()
    page.keyboard.press("Enter")
    expect(page.locator("#main")).to_be_focused()
    page.keyboard.press("Tab")
    expect(skip).not_to_be_focused()
    initial = skip.bounding_box()
    assert initial["y"] + initial["height"] <= 0 or initial["width"] <= 1, initial
    image(page, size, "after-skip")


def wizard(page, size):
    page.goto(BASE + "/permissions", wait_until="networkidle")
    slip = page.locator(".permit-slip")
    activate(page, slip.get_by_role("button", name="Careful"))
    expect(slip).to_contain_text("for 3 days")
    activate(page, slip.get_by_role("button", name="Standard"))
    activate(page, slip.get_by_role("button", name="Adjust", exact=True))
    adjust = page.get_by_text("Adjust limits", exact=True)
    expect(adjust).to_be_focused()
    cap = page.get_by_role("group", name="Buy limits").get_by_label("Per-trade cap")
    type_in(page, cap, "90")
    expect(slip).to_contain_text("90 USDC per trade")
    activate(page, slip.get_by_role("button", name="Show exactly what I'm signing"), reverse=True)
    review = page.get_by_role("region", name="Transaction review")
    expect(review).to_be_focused()
    exact = page.locator(".ff-preview")
    expect(exact).to_be_visible()
    expect(exact).to_contain_text("maxExecutionsPerWindow")
    reading_order = page.locator("main").aria_snapshot()
    assert reading_order.index("Blue Chip may buy") < reading_order.index("Adjust limits") < reading_order.index("Exact transaction receipt")
    expect(page.locator('[aria-live=polite]').filter(has_text="not simulated").first).to_contain_text("not simulated")
    raw = exact.get_by_text("Raw multicall calldata", exact=False)
    activate(page, raw)
    expect(exact.locator(":scope > details[open] .ff-raw")).to_contain_text("0x")
    raw_bytes = exact.get_by_role("region", name="Raw multicall bytes")
    tab_to(page, raw_bytes)
    page.keyboard.press("PageDown")
    page.wait_for_function("el => el.scrollTop > 0", arg=raw_bytes.element_handle())
    activate(page, slip.get_by_role("button", name="Advanced", exact=True), reverse=True)
    expect(page.get_by_text("Advanced settings", exact=True)).to_be_focused()
    tab_to(page, page.get_by_label("Adapter address"))
    ack = review.get_by_role("checkbox", name=re.compile("^I reviewed every call"))
    activate(page, ack, key="Space")
    expect(ack).to_be_checked()
    expect(review.get_by_role("button", name="Sign setup transaction")).to_be_disabled()
    block=exact.locator(":scope > details")
    box=block.bounding_box()
    bar=page.locator(".permit-sign").bounding_box()
    assert box["y"]+box["height"] <= bar["y"]+1,(box,bar)
    image(page,size,"wizard-review")


def change(page,size):
    page.goto(BASE + "/vault?tab=permissions", wait_until="networkidle")
    change_button=page.get_by_role("article",name="Grant #1").get_by_role("button",name="Change limits")
    activate(page,change_button)
    editor=page.get_by_role("region",name="Change permit limits")
    expect(editor).to_be_focused()
    type_in(page,editor.get_by_label("Per-trade cap"),"90")
    review=editor.get_by_role("button",name="Review new limits")
    activate(page,review)
    dlg=page.get_by_role("dialog",name="Review change to grant limits")
    expect(dlg).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(dlg.get_by_role("button",name="Back",exact=True)).to_be_focused()
    page.keyboard.press("Tab")
    expect(dlg.get_by_role("button",name="Close dialog")).to_be_focused()
    ack=dlg.get_by_role("checkbox",name=re.compile("^I reviewed the revocation"))
    activate(page,ack,key="Space")
    expect(ack).to_be_checked()
    expect(dlg.get_by_role("button",name="Sign with owner wallet")).to_be_disabled()
    image(page,size,"change")
    page.keyboard.press("Escape")
    expect(review).to_be_focused()
    activate(page,editor.get_by_role("button",name="Close",exact=True),reverse=True)
    expect(change_button).to_be_focused()


def pause(page,size):
    page.goto(BASE + "/vault?tab=permissions",wait_until="networkidle")
    pause_button=page.get_by_role("article",name="Grant #1").get_by_role("button",name="Pause",exact=True)
    activate(page,pause_button)
    dlg=page.get_by_role("dialog",name="Pause this permit")
    expect(dlg).to_be_focused()
    raw=dlg.get_by_text("Raw calldata",exact=False)
    activate(page,raw)
    expect(dlg.locator(".ff-raw")).to_contain_text("0x")
    expect(dlg.get_by_role("button",name="Sign with owner wallet")).to_be_disabled()
    image(page,size,"pause")
    page.keyboard.press("Escape")
    expect(pause_button).to_be_focused()


def withdraw_and_owner(page,size):
    page.goto(BASE + "/withdraw",wait_until="networkidle")
    type_in(page,page.get_by_placeholder("0.00"),"1.25")
    review=page.get_by_role("button",name="Review withdrawal")
    activate(page,review)
    dlg=page.get_by_role("dialog",name="Review your withdrawal")
    expect(dlg).to_be_focused()
    expect(dlg).to_contain_text("1250000")
    activate(page,dlg.get_by_text("Raw calldata",exact=False))
    expect(dlg.get_by_role("button",name="Sign with owner wallet")).to_be_disabled()
    image(page,size,"withdraw")
    page.keyboard.press("Escape")
    expect(review).to_be_focused()
    activate(page,page.locator("#owner-call > summary"))
    owner=page.locator("#owner-call")
    target = owner.get_by_label("Target",exact=True)
    expect(target).to_have_attribute("aria-invalid","true")
    message = target.get_attribute("aria-describedby")
    expect(page.locator(f'[id="{message}"]')).to_have_text("target must be a non-zero address.")
    type_in(page,owner.get_by_label("Target",exact=True),"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
    expect(owner.get_by_text("Raw ownerExecute calldata",exact=False)).to_be_visible()
    tab_to(page,owner.get_by_text("Raw ownerExecute calldata",exact=False))
    expect(owner.get_by_role("button",name="Simulate (eth_call)")).to_be_disabled()
    expect(owner.get_by_role("button",name="Sign owner call")).to_be_disabled()
    image(page,size,"owner-call")


def field_error(page, size):
    page.goto(BASE + "/permissions?operator=custom", wait_until="networkidle")
    operator = page.get_by_role("textbox", name=re.compile("^Operator address"))
    type_in(page,operator,"invalid")
    activate(page,page.get_by_role("button",name="Review & sign"),reverse=True)
    expect(operator).to_have_attribute("aria-invalid","true")
    message=operator.get_attribute("aria-describedby")
    expect(page.locator(f'[id="{message}"]')).to_contain_text("enter the Farmhand operator address")


def live_samples(page, size):
    page.goto(BASE + "/states", wait_until="networkidle")
    for message in ("Submitted. Waiting for confirmation", "Confirmed on-chain.", "Did not complete", "Rate limit reached. Window resets"):
        expect(page.locator('[aria-live=polite]').filter(has_text=message).first).to_contain_text(message)
    assert page.get_by_role("button", name="Retry", exact=True).evaluate(
        "element => getComputedStyle(element).transitionDuration"
    ) == "0s"


if __name__ == "__main__":
    with sync_playwright() as runner:
        browser=runner.chromium.launch()
        for w,h in [(1440,900),(1280,800),(390,844)]:
            page=browser.new_page(viewport={"width":w,"height":h},reduced_motion="reduce")
            page.set_default_timeout(10000)
            size=f"{w}x{h}"
            for check in (skip_check,wizard,change,pause,withdraw_and_owner,field_error,live_samples):
                check(page,size)
                print(f"PASS {size} {check.__name__}",flush=True)
            page.close()
        browser.close()

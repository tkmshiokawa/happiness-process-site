#!/usr/bin/env python3
"""Pair a private Grok Bot once, then save explicitly reported habit fields."""
import argparse
from datetime import date
from datetime import timedelta
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

BASE = "https://happiness-process-sync.tkm-shiokawa.workers.dev"
CONFIG = Path.home() / ".config" / "happiness-process"
SESSION = CONFIG / "session"

def call(path, payload, token=None):
    headers = {"Content-Type": "application/json", "User-Agent": "HappinessProcess-Grok/1.0"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = Request(BASE + path, data=json.dumps(payload).encode(), headers=headers, method="POST")
    try:
        with urlopen(request, timeout=25) as response:
            return json.load(response)
    except HTTPError as err:
        try:
            detail = json.load(err).get("error", "")
        except (ValueError, AttributeError):
            detail = ""
        raise SystemExit(f"保存サービス HTTP {err.code} {detail}") from None

def stash(path, value):
    CONFIG.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=CONFIG, delete=False) as f:
        f.write(value)
    os.replace(f.name, path)

def pair():
    result = call("/pair/start", {})
    # Print only the user-facing link. The polling credential stays on this device.
    stash(CONFIG / "pairing", json.dumps({"device": result["device_code"], "expires": time.time()+result["expires_in"]}))
    print("本人のブラウザで開き、表示コードを照合して接続してください。")
    print(result["verification_uri"])

def complete():
    pending = CONFIG / "pairing"
    if not pending.exists():
        raise SystemExit("まず pair を実行してください。")
    data = json.loads(pending.read_text())
    if time.time() >= data["expires"]:
        raise SystemExit("リンクの期限が切れました。pair をやり直してください。")
    result = call("/pair/poll", {"device_code":data["device"]})
    if result.get("pending"):
        raise SystemExit("本人の接続操作を待っています。")
    stash(SESSION, result["token"])
    pending.unlink()
    print("習慣アプリとの接続を確認しました。")

def record(message_id, day, fields):
    if not SESSION.exists():
        raise SystemExit("pair と finish で本人の許可を取得してください。")
    fields = json.loads(fields)
    if not isinstance(fields, dict):
        raise SystemExit("fields には入力項目のJSONオブジェクトを指定してください。")
    parsed = date.fromisoformat(day)
    monday = parsed - timedelta(days=parsed.weekday())
    values = {}
    for key, val in fields.items():
        if key in ("so", "go") and parsed < date(2026, 12, 16):
            raise SystemExit("追加した習慣は2026年12月16日以降に記録できます。")
        if key == "biz" and parsed < date(2026, 12, 27):
            raise SystemExit("個人事業は2026年12月27日以降に記録できます。")
        if key in ("th", "in", "so") and parsed > date(2026, 12, 20):
            raise SystemExit("この項目の記録対象は2026年12月20日までです。")
        if key in ("di", "ex", "biz", "en", "go", "th", "in", "so", "flow", "joy", "flowNote", "joyNote"):
            dest = f"day/{day}/{key}"
        elif key in ("week.q1","week.q2","week.q3"):
            dest = f"week/{monday.isoformat()}/{key[-2:]}"
        elif key in ("month.q1","month.q2","month.q3"):
            dest = f"month/{day[:7]}/{key[-2:]}"
        else:
            raise SystemExit("入力項目を確認してください。")
        values[dest] = val
    result=call("/record", {"request_id":message_id,"values":values}, SESSION.read_text().strip())
    if result.get("saved") is not True or result.get("values") != values:
        raise SystemExit("Driveへの保存を確認できませんでした。")
    print(json.dumps({"saved":True,"date":day,"fields":list(fields)}, ensure_ascii=False))

if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest="command", required=True)
    sub.add_parser("pair")
    sub.add_parser("finish")
    save=sub.add_parser("record")
    save.add_argument("--message-id", required=True, help="Stable chat message ID, reused on retries")
    save.add_argument("--date", required=True, help="YYYY-MM-DD in Japan")
    save.add_argument("--fields", help="JSON object. If omitted, read standard input.")
    args=parser.parse_args()
    if args.command=="pair":
        pair()
    elif args.command=="finish":
        complete()
    else:
        record(args.message_id, args.date, args.fields if args.fields is not None else sys.stdin.read())

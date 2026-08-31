from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any


DEFAULT_REDIRECT_URI = "http://127.0.0.1:8768/dingtalk/callback"


@dataclass
class CheckResult:
    name: str
    ok: bool
    details: dict[str, Any]


def parse_link(link: str) -> CheckResult:
    parsed = urllib.parse.urlparse(link)
    query = urllib.parse.parse_qs(parsed.query)
    values = {key: query.get(key, [""])[0] for key in ("route", "spaceId", "fileId", "type")}
    host = (parsed.hostname or "").lower()
    ok = bool(parsed.scheme == "https" and (host == "dingtalk.com" or host.endswith(".dingtalk.com")) and values["spaceId"] and values["fileId"])
    return CheckResult(
        "parse_link",
        ok,
        {
            "host": parsed.netloc,
            "path": parsed.path,
            **values,
        },
    )


class TrackingRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self) -> None:
        self.redirects: list[str] = []
        super().__init__()

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        self.redirects.append(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def request_url(url: str, method: str = "GET", body: dict[str, Any] | None = None) -> tuple[int, str, dict[str, str], bytes, list[str]]:
    redirect_handler = TrackingRedirectHandler()
    opener = urllib.request.build_opener(redirect_handler)
    data = None
    headers = {
        "User-Agent": "GasReport-DingTalk-Validation/1.0",
        "Accept": "*/*",
    }
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with opener.open(request, timeout=20) as response:
            return (
                response.status,
                response.geturl(),
                dict(response.headers.items()),
                response.read(65536),
                redirect_handler.redirects,
            )
    except urllib.error.HTTPError as error:
        return (
            error.code,
            error.geturl(),
            dict(error.headers.items()),
            error.read(65536),
            redirect_handler.redirects,
        )
    except urllib.error.URLError as error:
        return (
            0,
            url,
            {},
            str(error).encode("utf-8", errors="replace"),
            redirect_handler.redirects,
        )


def check_public_link(link: str) -> CheckResult:
    status, final_url, headers, body, redirects = request_url(link)
    content_type = headers.get("Content-Type", "")
    lower_body = body[:4096].lower()
    looks_like_excel = body.startswith(b"PK\x03\x04") or "spreadsheet" in content_type.lower()
    looks_like_download_landing = b"h5-download" in lower_body or b"dingtalk" in lower_body
    return CheckResult(
        "public_link_fetch",
        looks_like_excel,
        {
            "httpStatus": status,
            "finalUrl": final_url,
            "redirects": redirects,
            "contentType": content_type,
            "bytesRead": len(body),
            "looksLikeExcel": looks_like_excel,
            "looksLikeDownloadLanding": looks_like_download_landing,
            "conclusion": "direct_file_available" if looks_like_excel else "not_a_direct_file_download",
        },
    )


def check_org_access_token() -> CheckResult:
    app_key = os.getenv("DINGTALK_APP_KEY")
    app_secret = os.getenv("DINGTALK_APP_SECRET")
    if not app_key or not app_secret:
        return CheckResult(
            "org_access_token",
            False,
            {
                "skipped": True,
                "reason": "set DINGTALK_APP_KEY and DINGTALK_APP_SECRET to verify enterprise app token",
            },
        )
    status, final_url, headers, body, redirects = request_url(
        "https://api.dingtalk.com/v1.0/oauth2/accessToken",
        method="POST",
        body={"appKey": app_key, "appSecret": app_secret},
    )
    payload = json.loads(body.decode("utf-8", errors="replace") or "{}")
    token = payload.get("accessToken") or payload.get("access_token")
    return CheckResult(
        "org_access_token",
        bool(token),
        {
            "httpStatus": status,
            "finalUrl": final_url,
            "redirects": redirects,
            "contentType": headers.get("Content-Type", ""),
            "hasAccessToken": bool(token),
            "expireIn": payload.get("expireIn") or payload.get("expires_in"),
            "responseKeys": sorted(payload.keys()),
            "error": payload if not token else None,
        },
    )


def check_user_token() -> CheckResult:
    client_id = os.getenv("DINGTALK_CLIENT_ID")
    client_secret = os.getenv("DINGTALK_CLIENT_SECRET")
    auth_code = os.getenv("DINGTALK_AUTH_CODE")
    if not client_id or not client_secret or not auth_code:
        return CheckResult(
            "user_access_token",
            False,
            {
                "skipped": True,
                "reason": "set DINGTALK_CLIENT_ID, DINGTALK_CLIENT_SECRET, and DINGTALK_AUTH_CODE to verify user token",
            },
        )
    status, final_url, headers, body, redirects = request_url(
        "https://api.dingtalk.com/v1.0/oauth2/userAccessToken",
        method="POST",
        body={
            "clientId": client_id,
            "clientSecret": client_secret,
            "code": auth_code,
            "grantType": "authorization_code",
        },
    )
    payload = json.loads(body.decode("utf-8", errors="replace") or "{}")
    token = payload.get("accessToken") or payload.get("access_token")
    return CheckResult(
        "user_access_token",
        bool(token),
        {
            "httpStatus": status,
            "finalUrl": final_url,
            "redirects": redirects,
            "contentType": headers.get("Content-Type", ""),
            "hasAccessToken": bool(token),
            "expireIn": payload.get("expireIn") or payload.get("expires_in"),
            "responseKeys": sorted(payload.keys()),
            "error": payload if not token else None,
        },
    )


def build_user_auth_url(redirect_uri: str) -> CheckResult:
    client_id = os.getenv("DINGTALK_CLIENT_ID")
    if not client_id:
        return CheckResult(
            "user_auth_url",
            False,
            {
                "skipped": True,
                "reason": "set DINGTALK_CLIENT_ID to generate the OAuth authorization URL",
            },
        )
    query = urllib.parse.urlencode(
        {
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "client_id": client_id,
            "scope": "openid",
            "state": "gasreport-dingtalk-validation",
            "prompt": "consent",
        },
    )
    return CheckResult(
        "user_auth_url",
        True,
        {
            "url": f"https://login.dingtalk.com/oauth2/auth?{query}",
            "redirectUri": redirect_uri,
            "howToUse": "Open this URL in a browser where DingTalk is logged in. Copy the code query parameter from the redirect URL into DINGTALK_AUTH_CODE.",
        },
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate DingTalk Yunpan integration prerequisites.")
    parser.add_argument("--link", default=os.environ.get("DINGTALK_DOCUMENT_LINK", ""), help="DingTalk Yunpan preview link (kept outside source control)")
    parser.add_argument("--user-auth-url", action="store_true", help="Generate DingTalk OAuth URL for user token verification")
    parser.add_argument("--auth-url-only", action="store_true", help="Only generate the OAuth URL and skip network checks")
    parser.add_argument("--redirect-uri", default=DEFAULT_REDIRECT_URI, help="OAuth callback URL configured in DingTalk app")
    args = parser.parse_args()

    if not args.auth_url_only and not parse_link(args.link).ok:
        parser.error("Provide a valid HTTPS DingTalk document link with --link or DINGTALK_DOCUMENT_LINK")

    results = []
    if not args.auth_url_only:
        results.extend(
            [
                parse_link(args.link),
                check_public_link(args.link),
                check_org_access_token(),
            ],
        )
    if args.user_auth_url:
        results.append(build_user_auth_url(args.redirect_uri))
    if not args.auth_url_only:
        results.append(check_user_token())
    print(
        json.dumps(
            {
                "ok": all(item.ok for item in results[:2]),
                "results": [item.__dict__ for item in results],
                "nextStep": "Provide DingTalk app credentials and a documented file download/export API for spaceId/fileId.",
            },
            ensure_ascii=False,
            indent=2,
        ),
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

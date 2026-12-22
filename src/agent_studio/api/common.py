from hmac import compare_digest
from typing import Annotated

from fastapi import Depends, HTTPException, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

_bearer = HTTPBearer(auto_error=False)


def cms_authorization(token: str | None, *, enabled: bool, service: str):
    expected = token.encode("utf-8") if token else None

    def authorize(
        response: Response,
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
    ) -> None:
        if not enabled or expected is None:
            raise HTTPException(503, f"{service} API is not configured")
        if credentials is None or not compare_digest(
            credentials.credentials.encode("utf-8"), expected
        ):
            raise HTTPException(
                401, "Invalid CMS credentials", headers={"WWW-Authenticate": "Bearer"}
            )
        response.headers["Cache-Control"] = "no-store"

    return authorize


async def read_json_body(request: Request, limit: int) -> bytearray:
    content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if content_type != "application/json":
        raise HTTPException(415, "Use application/json")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > limit:
            raise HTTPException(413, "Request exceeds the size limit")
        body.extend(chunk)
    return body

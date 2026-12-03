"""
LLM Gateway for Azure OpenAI (GPT) and Azure Anthropic (Claude),
including synchronous chat, Server-Sent Events (SSE) token streaming,
and automatic malformed-JSON repair.
"""

from __future__ import annotations

import json
import logging
import os
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Iterator

logger = logging.getLogger("cmat.llm")


def load_env_file() -> None:
    env_path = Path(__file__).with_name(".env")
    if not env_path.exists():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def azure_configured() -> bool:
    load_env_file()
    required = [
        "AZURE_OPENAI_ENDPOINT",
        "AZURE_OPENAI_DEPLOYMENT",
        "AZURE_OPENAI_API_KEY",
        "AZURE_OPENAI_API_VERSION",
    ]
    return all(os.environ.get(k) for k in required)


def azure_anthropic_configured() -> bool:
    load_env_file()
    required = [
        "AZURE_ANTHROPIC_ENDPOINT",
        "AZURE_ANTHROPIC_DEPLOYMENT",
        "AZURE_ANTHROPIC_API_KEY",
    ]
    return all(os.environ.get(k) for k in required)


def normalize_provider(provider: str | None = None) -> str:
    selected = (provider or os.environ.get("CMAT_LLM_PROVIDER") or "gpt").strip().lower()
    if selected in ("anthropic", "claude", "sonnet"):
        return "anthropic"
    return "gpt"


def extract_json_object(text: str) -> dict:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            return json.loads(text[start:end + 1])
        raise


def anthropic_messages_url(endpoint: str) -> str:
    base = endpoint.rstrip("/")
    if base.endswith("/messages"):
        return base
    if base.endswith("/v1"):
        return f"{base}/messages"
    return f"{base}/v1/messages"


def anthropic_payload_from_messages(messages: list[dict], temperature: float = 0.2, max_tokens: int = 4096) -> dict:
    system_parts = []
    conversation = []
    for message in messages:
        role = str(message.get("role") or "user")
        content = str(message.get("content") or "")
        if role == "system":
            system_parts.append(content)
        elif role in ("user", "assistant"):
            conversation.append({"role": role, "content": content})
    if not conversation:
        conversation.append({"role": "user", "content": ""})
    payload = {
        "model": os.environ["AZURE_ANTHROPIC_DEPLOYMENT"],
        "messages": conversation,
        "max_tokens": max_tokens,
        "temperature": temperature,
    }
    if system_parts:
        payload["system"] = "\n\n".join(system_parts)
    return payload


def read_anthropic_text(body: dict) -> str:
    content = body.get("content")
    if isinstance(content, list):
        text_parts = [
            str(item.get("text") or "")
            for item in content
            if isinstance(item, dict) and item.get("type") in (None, "text")
        ]
        text = "\n".join(part for part in text_parts if part)
        if text:
            return text
    if isinstance(content, str):
        return content
    raise RuntimeError("Azure Anthropic returned an unexpected response shape.")


def call_azure_anthropic_chat(
    messages: list[dict],
    temperature: float = 0.2,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> str:
    if not azure_anthropic_configured():
        raise RuntimeError("Azure Anthropic is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_ANTHROPIC_ENDPOINT"]
    api_key = os.environ["AZURE_ANTHROPIC_API_KEY"]
    version = os.environ.get("AZURE_ANTHROPIC_VERSION", "2023-06-01")
    request = urllib.request.Request(
        anthropic_messages_url(endpoint),
        data=json.dumps(anthropic_payload_from_messages(messages, temperature, max_tokens)).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "api-key": api_key,
            "anthropic-version": version,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=int(timeout_seconds or 90)) as response:
            body = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        e.read()
        raise RuntimeError(f"Azure Anthropic failed with HTTP status {e.code}.") from e
    return read_anthropic_text(body)


def call_azure_chat(
    messages: list[dict],
    temperature: float = 0.2,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> str:
    if not azure_configured():
        raise RuntimeError("Azure OpenAI is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_OPENAI_ENDPOINT"].strip().rstrip("/")
    deployment = os.environ["AZURE_OPENAI_DEPLOYMENT"].strip()
    api_version = os.environ["AZURE_OPENAI_API_VERSION"].strip()
    api_key = os.environ["AZURE_OPENAI_API_KEY"].strip()
    url = f"{endpoint}/openai/deployments/{deployment}/chat/completions?api-version={api_version}"
    payload: dict = {"messages": messages, "max_completion_tokens": int(max_tokens or 4096)}
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "api-key": api_key},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=int(timeout_seconds or 90)) as response:
            body = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        error_body = ""
        try:
            error_body = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        logger.warning("Azure OpenAI HTTP %s: %s", e.code, error_body[:500])
        raise RuntimeError(f"Azure OpenAI failed with HTTP status {e.code}.") from e
    try:
        return body["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as e:
        raise RuntimeError("Azure OpenAI returned an unexpected response shape.") from e


def _azure_delta_text(payload: dict[str, Any]) -> str:
    choices = payload.get("choices") if isinstance(payload, dict) else None
    if not isinstance(choices, list) or not choices:
        return ""
    delta = choices[0].get("delta") if isinstance(choices[0], dict) else None
    if not isinstance(delta, dict):
        return ""
    content = delta.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str) and text:
                    parts.append(text)
        return "".join(parts)
    return ""


def call_azure_chat_stream(
    messages: list[dict],
    temperature: float = 0.2,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> Iterator[str]:
    if not azure_configured():
        raise RuntimeError("Azure OpenAI is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_OPENAI_ENDPOINT"].strip().rstrip("/")
    deployment = os.environ["AZURE_OPENAI_DEPLOYMENT"].strip()
    api_version = os.environ["AZURE_OPENAI_API_VERSION"].strip()
    api_key = os.environ["AZURE_OPENAI_API_KEY"].strip()
    url = f"{endpoint}/openai/deployments/{deployment}/chat/completions?api-version={api_version}"
    payload: dict[str, Any] = {
        "messages": messages,
        "max_completion_tokens": int(max_tokens or 4096),
        "stream": True,
    }
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "api-key": api_key},
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=int(timeout_seconds or 90)) as response:
            for raw_line in response:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line or not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if not data:
                    continue
                if data == "[DONE]":
                    break
                try:
                    payload = json.loads(data)
                except json.JSONDecodeError:
                    continue
                token = _azure_delta_text(payload)
                if token:
                    yield token
    except urllib.error.HTTPError as e:
        error_body = ""
        try:
            error_body = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        logger.warning("Azure OpenAI stream HTTP %s: %s", e.code, error_body[:500])
        raise RuntimeError(f"Azure OpenAI stream failed with HTTP status {e.code}.") from e


def call_azure_anthropic_chat_stream(
    messages: list[dict],
    temperature: float = 0.2,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> Iterator[str]:
    if not azure_anthropic_configured():
        raise RuntimeError("Azure Anthropic is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_ANTHROPIC_ENDPOINT"]
    api_key = os.environ["AZURE_ANTHROPIC_API_KEY"]
    version = os.environ.get("AZURE_ANTHROPIC_VERSION", "2023-06-01")
    payload = anthropic_payload_from_messages(messages, temperature, max_tokens)
    payload["stream"] = True

    request = urllib.request.Request(
        anthropic_messages_url(endpoint),
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "api-key": api_key,
            "anthropic-version": version,
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=int(timeout_seconds or 90)) as response:
            for raw_line in response:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line or not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if not data:
                    continue
                try:
                    event = json.loads(data)
                except json.JSONDecodeError:
                    continue
                if not isinstance(event, dict):
                    continue
                if event.get("type") == "content_block_delta":
                    delta = event.get("delta") or {}
                    token = delta.get("text") if isinstance(delta, dict) else ""
                    if isinstance(token, str) and token:
                        yield token
    except urllib.error.HTTPError as e:
        error_body = ""
        try:
            error_body = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        logger.warning("Azure Anthropic stream HTTP %s: %s", e.code, error_body[:500])
        raise RuntimeError(f"Azure Anthropic stream failed with HTTP status {e.code}.") from e


def call_llm_chat_stream(
    messages: list[dict],
    temperature: float = 0.2,
    provider: str | None = None,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> Iterator[str]:
    selected = normalize_provider(provider)
    if selected == "anthropic":
        yield from call_azure_anthropic_chat_stream(messages, temperature, max_tokens, timeout_seconds=timeout_seconds)
        return
    if reasoning_summary_mode():
        emitted = False
        try:
            for chunk in call_azure_responses_stream(messages, max_tokens, timeout_seconds=timeout_seconds):
                emitted = True
                yield chunk
            return
        except ReasoningUnsupportedError as err:
            if emitted:
                raise RuntimeError("Azure OpenAI stream failed.") from err
            logger.warning("Reasoning summaries unavailable; using chat completions: %s", err)
    yield from call_azure_chat_stream(messages, temperature, max_tokens, timeout_seconds=timeout_seconds)


class ReasoningDelta(str):
    """A streamed piece of the model's reasoning summary (never part of the answer text)."""


class ReasoningUnsupportedError(RuntimeError):
    pass


_REASONING_UNSUPPORTED = False


def _plain_message_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            str(part.get("text") or "") if isinstance(part, dict) else str(part or "") for part in content
        )
    return str(content or "")


def reasoning_summary_mode() -> str:
    """Returns the Responses API reasoning.summary mode, or "" when disabled/unsupported."""
    if _REASONING_UNSUPPORTED:
        return ""
    mode = os.environ.get("AZURE_OPENAI_REASONING_SUMMARY", "").strip().lower()
    if mode in ("", "0", "false", "off", "none", "no"):
        return ""
    return mode if mode in ("auto", "concise", "detailed") else "auto"


def call_azure_responses_stream(
    messages: list[dict],
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> Iterator[str]:
    """Streams a GPT reasoning model via the Responses API, yielding ReasoningDelta for summary text."""
    global _REASONING_UNSUPPORTED
    if not azure_configured():
        raise RuntimeError("Azure OpenAI is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_OPENAI_ENDPOINT"].strip().rstrip("/")
    deployment = os.environ["AZURE_OPENAI_DEPLOYMENT"].strip()
    api_key = os.environ["AZURE_OPENAI_API_KEY"].strip()
    effort = os.environ.get("AZURE_OPENAI_REASONING_EFFORT", "low").strip().lower() or "low"
    payload: dict[str, Any] = {
        "model": deployment,
        "input": [
            {"role": str(m.get("role") or "user"), "content": _plain_message_text(m.get("content"))}
            for m in messages
            if isinstance(m, dict)
        ],
        # Reasoning tokens count toward the output budget, so leave headroom for the answer.
        "max_output_tokens": int(max_tokens or 4096) + 4096,
        "reasoning": {"effort": effort, "summary": reasoning_summary_mode() or "auto"},
        "store": False,
        "stream": True,
    }
    request = urllib.request.Request(
        f"{endpoint}/openai/v1/responses",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "api-key": api_key},
        method="POST",
    )
    try:
        response = urllib.request.urlopen(request, timeout=int(timeout_seconds or 90))
    except urllib.error.HTTPError as e:
        error_body = ""
        try:
            error_body = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        logger.warning("Azure OpenAI responses HTTP %s: %s", e.code, error_body[:500])
        if e.code in (400, 404):
            # Deployment/API doesn't support reasoning summaries; stop retrying until restart.
            _REASONING_UNSUPPORTED = True
            raise ReasoningUnsupportedError(f"HTTP {e.code}") from e
        raise RuntimeError(f"Azure OpenAI stream failed with HTTP status {e.code}.") from e

    summary_parts = 0
    with response:
        for raw_line in response:
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if not data or data == "[DONE]":
                continue
            try:
                event = json.loads(data)
            except json.JSONDecodeError:
                continue
            kind = event.get("type") if isinstance(event, dict) else None
            if kind == "response.reasoning_summary_part.added":
                if summary_parts:
                    yield ReasoningDelta("\n\n")
                summary_parts += 1
            elif kind == "response.reasoning_summary_text.delta":
                delta = event.get("delta")
                if isinstance(delta, str) and delta:
                    yield ReasoningDelta(delta)
            elif kind == "response.output_text.delta":
                delta = event.get("delta")
                if isinstance(delta, str) and delta:
                    yield delta
            elif kind in ("response.failed", "error"):
                detail = event.get("response", {}).get("error") if kind == "response.failed" else event
                logger.warning("Azure OpenAI responses stream error: %s", str(detail)[:500])
                raise RuntimeError("Azure OpenAI stream failed.")
            elif kind in ("response.completed", "response.incomplete"):
                break


def sse_data(payload: dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def public_llm_error(err: Exception) -> str:
    if is_timeout_error(err):
        return "The AI service took too long to respond. Please try again."
    message = str(err or "")
    if "is not configured" in message or "not set" in message.lower():
        return message
    return "The AI service could not complete this request. Please try again."


def stream_tokens_as_sse(tokens: Iterator[str]) -> Iterator[str]:
    try:
        for token in tokens:
            if not token:
                continue
            if isinstance(token, ReasoningDelta):
                yield sse_data({"thinking": str(token)})
            else:
                yield sse_data({"token": token})
        yield sse_data({"done": True})
    except Exception as err:
        logger.warning("LLM stream failed: %s", err)
        yield sse_data({"error": public_llm_error(err)})
        yield sse_data({"done": True})


def call_llm_chat(
    messages: list[dict],
    temperature: float = 0.2,
    provider: str | None = None,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> str:
    selected = normalize_provider(provider)
    if selected == "anthropic":
        return call_azure_anthropic_chat(messages, temperature, max_tokens, timeout_seconds=timeout_seconds)
    return call_azure_chat(messages, temperature, max_tokens, timeout_seconds=timeout_seconds)


def is_timeout_error(err: Exception) -> bool:
    message = str(err or "").lower()
    return isinstance(err, TimeoutError) or "timed out" in message or "timeout" in message


def parse_llm_json_with_repair(raw: str, provider: str | None = None, max_tokens: int = 4096) -> dict:
    try:
        return extract_json_object(raw)
    except json.JSONDecodeError as initial_error:
        repair_messages = [
            {
                "role": "system",
                "content": (
                    "You fix malformed JSON. Return only a valid JSON object. "
                    "Do not add markdown fences or extra commentary."
                ),
            },
            {
                "role": "user",
                "content": (
                    "The following output was intended to be JSON but failed to parse. "
                    "Repair it and return only valid JSON.\n"
                    "Keep values concise and preserve the same top-level/object structure.\n\n"
                    f"{raw}"
                ),
            },
        ]
        repaired_raw = call_llm_chat(
            repair_messages,
            temperature=0,
            provider=provider,
            max_tokens=max_tokens,
        )
        try:
            return extract_json_object(repaired_raw)
        except json.JSONDecodeError as repair_error:
            raise ValueError(
                "Model returned invalid JSON and repair attempt failed. "
                f"Initial parse error: {initial_error.msg} at line {initial_error.lineno}, "
                f"column {initial_error.colno}. Repair parse error: {repair_error.msg} at "
                f"line {repair_error.lineno}, column {repair_error.colno}."
            ) from repair_error

#!/usr/bin/env python3
"""
web_tools.py — Modular web search & extraction tools for wa-bridge.
Uses duckduckgo-search for search, trafilatura + Jina Reader fallback for extraction.
No browser/Playwright dependencies. Designed for VPS with limited RAM.
"""

import json
import sys
import subprocess
from typing import Optional


def search_ddg(query: str, max_results: int = 5) -> list[dict]:
    """
    Search via DuckDuckGo (no API key, no rate limit issues).
    Returns list of {title, url, snippet}.
    """
    try:
        from ddgs import DDGS
        results = []
        with DDGS(timeout=15) as ddgs:
            for r in ddgs.text(query, max_results=max_results):
                results.append({
                    "title": r.get("title", ""),
                    "url": r.get("href", ""),
                    "snippet": r.get("body", ""),
                })
        return results
    except Exception as e:
        return [{"error": str(e)}]


def extract_content(url: str, max_chars: int = 3000) -> str:
    """
    Extract content from URL.
    Primary: trafilatura (local, fast, Chrome UA via config).
    Fallback: Jina Reader via curl if trafilatura output < 200 chars.
    Returns markdown text, capped at max_chars.
    """
    import os
    content = ""
    config_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "traf_config.cfg")

    # Primary: trafilatura with Chrome User-Agent
    try:
        import trafilatura
        from trafilatura.settings import use_config
        config = use_config(config_path) if os.path.exists(config_path) else None
        downloaded = trafilatura.fetch_url(url, config=config)
        if downloaded:
            extracted = trafilatura.extract(
                downloaded,
                output_format="markdown",
                include_links=True,
                favor_precision=True,
            )
            if extracted and len(extracted.strip()) >= 200:
                content = extracted.strip()
    except Exception:
        pass

    # Fallback: Jina Reader with Chrome UA header
    if len(content) < 200:
        try:
            result = subprocess.run(
                ["curl", "-sL", "--max-time", "15",
                 "-H", "X-Return-Format: markdown",
                 "-H", "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
                 f"https://r.jina.ai/{url}"],
                capture_output=True, text=True, timeout=18,
            )
            jina_out = result.stdout.strip()
            if jina_out and len(jina_out) > len(content):
                content = jina_out
        except Exception:
            pass

    # Cap output
    if len(content) > max_chars:
        content = content[:max_chars] + "\n\n[...truncated]"

    return content if content else "(extraction failed — no content retrieved)"


# ─── CLI interface for wa-bridge integration ────────────────────────────────
if __name__ == "__main__":
    if len(sys.argv) < 3:
        print(json.dumps({"error": "Usage: web_tools.py <search|extract> <query|url> [max_results|max_chars]"}))
        sys.exit(1)

    action = sys.argv[1]

    if action == "search":
        query = sys.argv[2]
        max_r = int(sys.argv[3]) if len(sys.argv) > 3 else 5
        results = search_ddg(query, max_r)
        print(json.dumps(results, ensure_ascii=False))

    elif action == "extract":
        url = sys.argv[2]
        max_c = int(sys.argv[3]) if len(sys.argv) > 3 else 3000
        content = extract_content(url, max_c)
        print(content)

    else:
        print(json.dumps({"error": f"Unknown action: {action}. Use 'search' or 'extract'."}))
        sys.exit(1)

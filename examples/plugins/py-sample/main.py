# Copyright (c) 2019-2026 Five Squared Interactive
# SPDX-License-Identifier: MIT
"""A sample Python plugin: the smallest world server written in Python.

  whoami   who: reader      says who the host says is asking
  report   who: placement   counts the world's placements, tells visitors, and publishes the count as a file
  wait     who: reader      sleeps, to show a slow handler does not hold up the others

A verb open to every reader tells visitors only what the world is for: nothing
here says which interpreter runs it, or where on the machine it lives.

Handlers are plain functions and each call runs on its own thread, so
`wait` may sleep, or call a long computation, without stalling `whoami`.
"""

import json
import sys
import time

_ctx = None


def whoami(request):
    # `principal` is the host's: the name on a pass it verified, or None. Whatever the visitor wrote is in `body`.
    return {"status": 200, "body": {"principal": request["principal"], "scopes": request["scopes"], "body": request["body"]}}


def report(request):
    snapshot = _ctx.world.snapshot()
    count = len(snapshot["placements"])
    data = json.dumps({"placements": count, "world_seq": snapshot["world_seq"]}).encode("utf-8")
    published = _ctx.files.put("report.json", data, "json")
    told = _ctx.visitors.publish("report", {"placements": count, "file": published["ref"]})
    return {"status": 200, "body": {"placements": count, "file": published["ref"], "n": told["n"]}}


def wait(request):
    body = request["body"] if isinstance(request["body"], dict) else {}
    seconds = body.get("seconds", 2)
    # Held to a range: a visitor's number is never trusted to be sensible.
    time.sleep(max(0, min(float(seconds) if isinstance(seconds, (int, float)) else 2, 5)))
    return {"status": 200, "body": "waited"}


def start(ctx):
    global _ctx
    _ctx = ctx
    ctx.requests.handle("whoami", whoami)
    ctx.requests.handle("report", report)
    ctx.requests.handle("wait", wait)
    ctx.log.info("the Python sample is up", {"python": sys.version.split()[0]})


def stop():
    _ctx.log.info("the Python sample is stopping")

#!/usr/bin/env python3

import argparse
import math
import statistics
import threading
import time


def measure(fn, samples, delay):
    overshoots = []
    for _ in range(samples):
        start = time.perf_counter()
        fn()
        overshoots.append((time.perf_counter() - start - delay) * 1000.0)
    return overshoots


def main():
    parser = argparse.ArgumentParser(
        description="Measure timer sleep and condvar wait overshoot in milliseconds."
    )
    parser.add_argument(
        "--samples",
        type=int,
        default=12,
        help="Number of wait samples per measurement (default: 12).",
    )
    parser.add_argument(
        "--delay",
        type=float,
        default=0.4,
        help="Wait duration in seconds for each sample (default: 0.4).",
    )
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be at least 1")
    if not math.isfinite(args.delay) or args.delay <= 0 or args.delay > 3600:
        parser.error("--delay must be a finite number in (0, 3600]")

    sleep_ms = measure(lambda: time.sleep(args.delay), args.samples, args.delay)
    event = threading.Event()
    condvar_ms = measure(lambda: event.wait(args.delay), args.samples, args.delay)
    delay_ms = round(args.delay * 1000)

    print(
        "sleep(%dms) overshoot ms: median %.1f max %.1f | condvar wait overshoot ms: median %.1f max %.1f"
        % (
            delay_ms,
            statistics.median(sleep_ms),
            max(sleep_ms),
            statistics.median(condvar_ms),
            max(condvar_ms),
        )
    )


if __name__ == "__main__":
    main()

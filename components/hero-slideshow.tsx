"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  createInitialSlideStates,
  createTimerRegistry,
  firstReadyIndex,
  nextReadyIndex,
  type SlideLoadState,
  withSlideState,
} from "@/lib/hero-slideshow";

export type HeroSlideId = "villa" | "living" | "bathroom" | "wellness";

const HERO_SLIDES: ReadonlyArray<{
  id: HeroSlideId;
  src: string;
  /** Per-slide crop for mobile / desktop — keeps focal subjects in frame. */
  objectPosition: string;
  altKey: "villaAlt" | "livingAlt" | "bathroomAlt" | "wellnessAlt";
}> = [
  {
    id: "villa",
    src: "/images/hero/hero-villa.webp",
    objectPosition: "object-[60%_42%] sm:object-[55%_40%]",
    altKey: "villaAlt",
  },
  {
    id: "living",
    src: "/images/hero/hero-living.webp",
    objectPosition: "object-[58%_45%] sm:object-center",
    altKey: "livingAlt",
  },
  {
    id: "bathroom",
    src: "/images/hero/hero-bathroom.webp",
    objectPosition: "object-[45%_40%] sm:object-[48%_42%]",
    altKey: "bathroomAlt",
  },
  {
    id: "wellness",
    src: "/images/hero/hero-wellness.webp",
    objectPosition: "object-[50%_45%] sm:object-center",
    altKey: "wellnessAlt",
  },
] as const;

const INTERVAL_MS = 6000;
const CROSSFADE_MS = 1500;

export default function HeroSlideshow() {
  const t = useTranslations("Hero");
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [slideStates, setSlideStates] = useState<SlideLoadState[]>(() =>
    createInitialSlideStates(HERO_SLIDES.length),
  );

  const slideStatesRef = useRef(slideStates);
  const activeRef = useRef(active);
  const pausedRef = useRef(paused);
  const reduceMotionRef = useRef(reduceMotion);
  const tabVisibleRef = useRef(true);
  const transitioningRef = useRef(false);
  const timersRef = useRef(
    createTimerRegistry(
      (id) => window.clearInterval(id),
      (id) => window.clearTimeout(id),
    ),
  );

  useEffect(() => {
    slideStatesRef.current = slideStates;
  }, [slideStates]);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);
  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);
  useEffect(() => {
    reduceMotionRef.current = reduceMotion;
  }, [reduceMotion]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => {
      reduceMotionRef.current = mq.matches;
      setReduceMotion(mq.matches);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    const onVis = () => {
      tabVisibleRef.current = document.visibilityState === "visible";
    };
    onVis();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Priority decode for slide 0; sequential background preload for the rest.
  useEffect(() => {
    let cancelled = false;

    const markState = (index: number, nextState: SlideLoadState) => {
      if (cancelled) return;
      setSlideStates((prev) => withSlideState(prev, index, nextState));
    };

    const loadImage = (index: number) =>
      new Promise<void>((resolve) => {
        const src = HERO_SLIDES[index].src;
        const existing = document.querySelector<HTMLImageElement>(
          `img[data-hero-slide="${index}"]`,
        );
        if (existing?.complete && existing.naturalWidth > 0) {
          markState(index, "ready");
          resolve();
          return;
        }
        const img = new Image();
        img.decoding = "async";
        img.onload = () => {
          markState(index, "ready");
          resolve();
        };
        img.onerror = () => {
          markState(index, "failed");
          resolve();
        };
        img.src = src;
      });

    void (async () => {
      await loadImage(0);
      for (let i = 1; i < HERO_SLIDES.length; i += 1) {
        if (cancelled) return;
        await loadImage(i);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const timers = timersRef.current;
    timers.clearAll();
    if (reduceMotion) return () => timers.clearAll();

    const tick = () => {
      if (pausedRef.current || reduceMotionRef.current) return;
      if (!tabVisibleRef.current) return;
      if (transitioningRef.current) return;
      const next = nextReadyIndex(slideStatesRef.current, activeRef.current);
      if (next == null) return;
      transitioningRef.current = true;
      setActive(next);
      timers.setTimeout(
        window.setTimeout(() => {
          transitioningRef.current = false;
        }, CROSSFADE_MS),
      );
    };

    timers.setInterval(window.setInterval(tick, INTERVAL_MS));
    return () => {
      transitioningRef.current = false;
      timers.clearAll();
    };
  }, [reduceMotion]);

  const showControls = !reduceMotion;
  const hasAnyReady = firstReadyIndex(slideStates) !== -1;
  const isStaticFallback = !hasAnyReady;
  const visibleIndex =
    slideStates[active] === "ready" ? active : firstReadyIndex(slideStates);

  return (
    <>
      <div
        className={`hero-slideshow absolute inset-0 ${
          isStaticFallback ? "is-fallback" : ""
        }`}
        aria-roledescription="carousel"
        aria-label={t("slideshowAria")}
      >
        <div className="hero-slideshow-frames absolute inset-0 animate-hero-media">
          {HERO_SLIDES.map((slide, index) => {
            const isActive =
              visibleIndex !== -1 &&
              visibleIndex === index &&
              slideStates[index] === "ready";
            return (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={slide.id}
                data-hero-slide={index}
                src={slide.src}
                alt={isActive ? t(slide.altKey) : ""}
                aria-hidden={!isActive}
                decoding={index === 0 ? "sync" : "async"}
                fetchPriority={index === 0 ? "high" : "low"}
                loading={index === 0 ? "eager" : "lazy"}
                data-load-state={slideStates[index]}
                className={`hero-slideshow-slide absolute inset-0 h-full w-full object-cover ${slide.objectPosition} ${
                  isActive ? "is-active" : ""
                }`}
              />
            );
          })}
        </div>
      </div>

      {showControls ? (
        <button
          type="button"
          className="hero-slideshow-toggle"
          aria-label={paused ? t("slideshowPlay") : t("slideshowPause")}
          aria-pressed={paused}
          onClick={() => setPaused((value) => !value)}
        >
          <span className="hero-slideshow-toggle-icon" aria-hidden="true">
            {paused ? (
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M8 5.5v13l11-6.5-11-6.5z" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M7 5h3.5v14H7V5zm6.5 0H17v14h-3.5V5z" />
              </svg>
            )}
          </span>
        </button>
      ) : null}
    </>
  );
}



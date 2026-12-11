import React, { useEffect, useState } from "react";
import { gravatarHash, gravatarUrl, initialOf } from "../lib/gravatar";

interface Props {
  /** The address to look up; empty shows the initial. */
  email: string;
  /** Whose avatar it is: the initial's source, and nothing else. */
  name: string;
  /** Square size in CSS pixels. */
  size?: number;
}

/**
 * The owner's Gravatar, or the initial of their name when there is no email,
 * or the image fails to load.
 *
 * Decorative (alt=""): it always sits beside the name it pictures, so a
 * screen reader announcing it too would only repeat that name.
 */
export function Avatar({ email, name, size = 28 }: Props) {
  const [hash, setHash] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setFailed(false);
    gravatarHash(email)
      .then((h) => {
        if (live) setHash(h);
      })
      .catch(() => {
        if (live) setHash(null);
      });
    return () => {
      live = false;
    };
  }, [email]);

  const box = { width: size, height: size };
  if (hash && !failed) {
    return (
      <img
        src={gravatarUrl(hash, size)}
        alt=""
        width={size}
        height={size}
        // No Referer: gravatar.com learns the hash it was asked for, not
        // where the dashboard runs.
        referrerPolicy="no-referrer"
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
        className="rounded-full shrink-0 bg-hover"
        style={box}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="rounded-full shrink-0 inline-flex items-center justify-center bg-brand-soft text-brand font-semibold"
      style={{ ...box, fontSize: Math.round(size * 0.45) }}
    >
      {initialOf(name)}
    </span>
  );
}

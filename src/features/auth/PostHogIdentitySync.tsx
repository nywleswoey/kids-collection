'use client';

import { useEffect } from 'react';
import posthog from 'posthog-js';

interface Props {
  userId: string;
  email: string;
  name?: string | null;
}

/**
 * Syncs authenticated user identity to PostHog. Calls `posthog.identify` on
 * mount, and again when the user ID, email or name changes. Renders nothing (effect-only component).
 */
export function PostHogIdentitySync({ userId, email, name }: Props) {
  useEffect(() => {
    posthog.identify(userId, {
      email,
      ...(name ? { name } : {}),
    });
  }, [userId, email, name]);

  return null;
}

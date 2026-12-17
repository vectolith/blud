# branding

Two masters, one role each. They are not interchangeable.

## The two masters

Both are 1500 × 1500 PNGs, transparent outside the rounded tile. The outer backdrop
and drop shadow were cut off; the tile itself stays because it is part of the mark.
The artwork is never redrawn or altered: every other file is a plain Lanczos resize
of one of these two.

- `app-icon.png`: the peeking tile (peek). **The app icon and the link preview.**
- `mascot.png`: the blob on the tile. **The full mascot.**

The full mascot carries one global luminance curve so its blob and tile white match
the peek's grade; the peek file is the original. Textures are not touched.

## Files

    assets/branding/app-icon.png             the peek master, 1500
    assets/branding/mascot.png               the full mascot master, 1500
    assets/branding/mascot-blink.gif         README blink, light, 256
    assets/branding/mascot-blink-dark.gif    README blink, dark, 256
    assets/branding/social-preview.png       repository social preview card

Derived from the peek master (app icon and link preview):

    console/icon-512.png         512   manifest icon, og:image, Twitter image
    console/icon-192.png         192   manifest icon
    console/apple-touch-icon.png 180   iOS home screen
    console/favicon.ico          16/32/48
    apps/blud-mobile/assets/icon.png         1024  iOS/Android icon, flattened on the tile white (iOS forbids alpha)
    apps/blud-mobile/assets/adaptive-icon.png       peek inside the 66% safe circle, Android adaptive

Derived from the full mascot:

    console/mascot.png           512   sign-in screen on the web console
    console/mascot-blob.png      blob only, no tile (typing indicator)
    console/mascot-blink/        blink frames for the console mascot
    apps/blud-mobile/assets/mascot.png  512  sign-in and home screens
    apps/blud-mobile/assets/mascot-blob.png  blob only, no tile
    apps/blud-mobile/assets/mascot-blink/     blink frames for the app mascot
    apps/blud-mobile/assets/splash.png  1024  on #0b0b0c

## The blink

`mascot-blink.gif` and `mascot-blink-dark.gif` are built from `mascot.png`, 256 px,
one loop every 4 seconds: 3.6 s open, then a 0.4 s blink. The master is not modified;
the blink frames are derived in memory. The README picks the light or dark file with
`<picture>` and `prefers-color-scheme`.

## Rules

- Never redraw, recolour, flip or add to either master.
- The tile is part of both marks; do not crop it away.
- The app icon is the peek, never the full mascot. The full mascot is for avatars,
  the splash, in-app headers and sign-in screens.
- Keep clear space of 0.25 of the tile width around the app icon.

Regenerate the derived files from the masters with `apps/blud-mobile/scripts/generate-assets.py`
and the blink GIFs from `mascot.png` with the blink builder.

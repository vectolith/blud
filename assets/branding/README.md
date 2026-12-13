# branding

Two marks. They are not interchangeable.

## blud-mark.svg

The logo. Hexagonal veil mark, 32-unit box, #0B0B0C on light grounds. This is the identity used
wherever the project is represented as an organisation: README header, org profile, package banners.

## mascot.svg

The character. Bare pear body, #0033CC, two white dot eyes. Not the logo, never used in its place.

- One path and two circles. No gradients, no filters, no embedded raster, 1233 bytes.
- Body is a single closed curve fitted in a 512 box; bounds x 139-373, y 110-477.
- Eyes r=18 at (224,296) and (296,302). The 6px vertical offset is the only expression.
- Crown leans right. That lean is the identity.

### Rules

- Clear space 0.25 of body height. Nothing crosses it.
- Minimum 32px for clean render, 24px absolute floor. No 16px: the dots fuse into a bar.
- Never flip horizontally. Never recolour. Never add a mouth, limbs or a face.
- On light or neutral grounds use avatar/mascot-light.png. On dark use avatar/mascot-dark.png.
  On brand blue the body would vanish, so avatar/mascot-on-blue.png inverts it: white body, blue eyes.

### Files

    mascot.svg                    master, never redrawn
    avatar/mascot-256.png         plain render, transparent
    avatar/mascot-light.png       512, #F7F6F2 ground
    avatar/mascot-dark.png        512, #0B0D12 ground
    avatar/mascot-on-blue.png     512, #0033CC ground, inverted

PNG sizes 512 through 24 and a favicon (32, 64) are built from the master with rsvg-convert; regenerate
rather than edit.

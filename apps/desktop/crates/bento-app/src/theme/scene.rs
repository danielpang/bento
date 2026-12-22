//! The moving picture an animated theme draws behind the window: a rune-fx fill in the theme's
//! colors, with a dark and a light version.

use rune_fx::*;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scene {
    Daybreak,
    Tide,
    Ink,
    Riso,
    Lava,
    Arcade,
    Acrylic,
    Marble,
    Oil,
}

/// The first effect mark a scene takes; `metal`'s own kinds sit below it.
const MARK: u32 = 32;

impl Scene {
    pub const ALL: [Scene; 9] =
        [Scene::Daybreak, Scene::Tide, Scene::Ink, Scene::Riso, Scene::Lava, Scene::Arcade, Scene::Acrylic, Scene::Marble, Scene::Oil];

    pub fn mark(self) -> u32 {
        MARK + Self::ALL.iter().position(|s| *s == self).unwrap_or(0) as u32
    }

    pub fn from_mark(mark: u32) -> Option<Scene> {
        Self::ALL.get(mark.checked_sub(MARK)? as usize).copied()
    }

    /// What a card says the theme's background is.
    pub fn about(self) -> &'static str {
        match self {
            Scene::Daybreak => "A slow gradient of cobalt and orange",
            Scene::Tide => "Bands of water that roll and sway",
            Scene::Ink => "Ink stirred slowly through water",
            Scene::Riso => "Print dots that breathe, in two inks",
            Scene::Lava => "Glossy blobs that drift and merge",
            Scene::Arcade => "Drifting pixels in four shades",
            Scene::Acrylic => "Poured paint in teal, magenta and gold",
            Scene::Marble => "Veins of pigment folding through stone",
            Scene::Oil => "Oil on dark water, slowly turning",
        }
    }

    // Speeds are well under rune-fx's defaults: a background should move slower than the work on it.
    pub fn fill(self, dark: bool) -> FillParams {
        let stops = |d: &[u32], l: &[u32]| Stops::hex(if dark { d } else { l });
        let one = |d: u32, l: u32| rgb(if dark { d } else { l });
        match self {
            Scene::Daybreak => MeshGradientParams {
                colors: stops(&[0x0a0f2e, 0x1d3fd8, 0xff8a3d, 0x2a1a6e, 0x0d1a4a, 0xb8431a], &[0xfff3e4, 0xffc89b, 0xa9bfff, 0xffe6c9, 0xe2e9ff, 0xffb27a]),
                drift: 0.16,
                speed: 0.12,
                sharpness: 1.4,
                warp: 0.45,
                ..MeshGradientParams::dusk()
            }
            .into(),
            Scene::Tide => WaveParams {
                colors: stops(&[0x0a1a2e, 0x0d2a48, 0x124066, 0x1a5a86, 0x2a7ba6], &[0xf2fbff, 0xd3efff, 0xa9dcf7, 0x7cc4ec, 0x56a9dc]),
                amplitude: 0.045,
                frequency: 1.3,
                speed: 0.14,
                softness: 0.004,
                ..WaveParams::sea()
            }
            .into(),
            Scene::Ink => SwirlParams {
                colors: stops(&[0x07060f, 0x241a6b, 0x6b2a9c, 0x1b7f9c], &[0xfbf8ff, 0xe1d8ff, 0xc9b8f5, 0xbfe6f0]),
                scale: 220.0,
                speed: 0.07,
                twist: 0.4,
                warp: 1.2,
            }
            .into(),
            Scene::Riso => HalftoneParams {
                input: FillInput::Noise,
                ink: one(0xff6a4a, 0xe5492f),
                base: one(0x151a33, 0xf5ecdb),
                cell: 9.0,
                scale: 260.0,
                speed: 0.08,
                bias: -0.5,
                contrast: 1.3,
                ..HalftoneParams::default()
            }
            // Dots at full ink sit too loud under text.
            .intensity(0.42),
            Scene::Lava => MetaballParams {
                colors: stops(&[0xff5e3a, 0xff9a3c, 0xff2d6f], &[0xff9d7a, 0xffc46b, 0xff8fb0]),
                base: one(0x180d1c, 0xfff1ea),
                count: 6,
                size: 0.22,
                speed: 0.14,
                gloss: 0.35,
            }
            .into(),
            // The three paints are one fluid, a ramp of pigment folded through warped noise, so
            // they differ in pigment, in how tightly it folds, and in how far it turns.
            Scene::Acrylic => SwirlParams {
                colors: stops(&[0x0b2a3f, 0x12a5a0, 0xf2f0e6, 0xe23d8a, 0xf2b441, 0x2a1a55], &[0xbfeee9, 0x5fd0c8, 0xfffaf0, 0xf59ac0, 0xfad98a, 0xc9b8f0]),
                scale: 520.0,
                speed: 0.16,
                twist: 0.15,
                warp: 2.2,
            }
            .intensity(0.8),
            Scene::Marble => SwirlParams {
                colors: stops(&[0x15161a, 0x2b2d35, 0x8f8a80, 0x23252b, 0x4a4438], &[0xf6f3ec, 0xe4ded2, 0x9a9388, 0xf1ede4, 0xcfc4b0]),
                scale: 420.0,
                speed: 0.1,
                twist: 0.05,
                warp: 2.5,
            }
            .into(),
            Scene::Oil => SwirlParams {
                colors: stops(&[0x050608, 0x1b2f6b, 0x1fa38f, 0xb9d04a, 0xd0468f, 0x0a0b12], &[0xeef0f6, 0xb9c8f5, 0xa9e6d9, 0xe6efae, 0xf3bcd9, 0xf6f4fb]),
                scale: 560.0,
                speed: 0.13,
                twist: 0.9,
                warp: 1.7,
            }
            .intensity(0.8),
            Scene::Arcade => DitherParams {
                pattern: DitherPattern::Bayer8,
                input: FillInput::Noise,
                colors: stops(&[0x0b1f14, 0x16402a, 0x2f7a47, 0x6cc46a], &[0xcfe8b8, 0xe2f2cf, 0xeff8e2, 0xf8fcf0]),
                pixel: 4.0,
                scale: 240.0,
                speed: 0.08,
                ..DitherParams::bayer()
            }
            .intensity(0.75),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_scene_keeps_its_mark() {
        for s in Scene::ALL {
            assert_eq!(Scene::from_mark(s.mark()), Some(s));
        }
        assert_eq!(Scene::from_mark(0), None);
        assert_eq!(Scene::from_mark(MARK + Scene::ALL.len() as u32), None);
    }
}

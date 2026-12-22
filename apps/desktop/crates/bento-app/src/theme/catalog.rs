//! The themes a person can pick, each with a dark and a light variant: ports of open source
//! editor themes (all MIT licensed), then Bento's animated themes, which bring a moving background. Colors are the theme's own; `tokens` lifts any that would
//! read too faintly in Bento's places.

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Palette {
    /// The window behind everything.
    pub bg: u32,
    /// Sidebars and settings panels.
    pub panel: u32,
    /// Cards and fields.
    pub raised: u32,
    pub line: u32,
    pub text: u32,
    /// Secondary text; `None` mixes one from the text.
    pub dim: Option<u32>,
    pub accent: u32,
    pub blue: u32,
    pub green: u32,
    pub red: u32,
    pub yellow: u32,
}

pub struct Theme {
    pub id: &'static str,
    pub name: &'static str,
    /// Where the colors come from, for the picker's tooltip.
    pub source: &'static str,
    /// `None` for Bento's own, whose tokens are written out in full.
    pub variants: Option<(Palette, Palette)>,
    /// The moving background of an animated theme.
    pub scene: Option<Scene>,
}

macro_rules! p {
    ($bg:literal $panel:literal $raised:literal $line:literal ; $text:literal $dim:expr ; $accent:literal $blue:literal $green:literal $red:literal $yellow:literal) => {
        Palette { bg: $bg, panel: $panel, raised: $raised, line: $line, text: $text, dim: $dim, accent: $accent, blue: $blue, green: $green, red: $red, yellow: $yellow }
    };
}

use super::scene::Scene;

pub const BENTO: &str = "bento";

pub static THEMES: &[Theme] = &[
    Theme { id: BENTO, name: "Bento", source: "Bento's own colors", variants: None, scene: None },
    Theme {
        id: "vscode",
        name: "VS Code",
        source: "Dark Modern and Light Modern, from Visual Studio Code",
        variants: Some((
            p!(0x181818 0x1f1f1f 0x262626 0x3c3c3c ; 0xcccccc Some(0x9d9d9d) ; 0x4daafc 0x4daafc 0x2ea043 0xf85149 0xcca700),
            p!(0xf3f3f3 0xf8f8f8 0xffffff 0xe5e5e5 ; 0x3b3b3b Some(0x616161) ; 0x005fb8 0x005fb8 0x2ea043 0xf85149 0xbf8803),
        )),
        scene: None,
    },
    Theme {
        id: "github",
        name: "GitHub",
        source: "GitHub's Primer colors",
        variants: Some((
            p!(0x0d1117 0x151b23 0x1c2128 0x30363d ; 0xe6edf3 Some(0x9198a1) ; 0x4493f8 0x4493f8 0x3fb950 0xf85149 0xd29922),
            p!(0xf6f8fa 0xfafbfc 0xffffff 0xd1d9e0 ; 0x1f2328 Some(0x59636e) ; 0x0969da 0x0969da 0x1a7f37 0xd1242f 0x9a6700),
        )),
        scene: None,
    },
    Theme {
        id: "one",
        name: "One",
        source: "One Dark and One Light, from Atom",
        variants: Some((
            p!(0x282c34 0x2c313a 0x333842 0x3e4451 ; 0xd7dae0 Some(0x9da5b4) ; 0x61afef 0x61afef 0x98c379 0xe06c75 0xe5c07b),
            p!(0xeaeaeb 0xf3f3f4 0xfafafa 0xdbdbdc ; 0x383a42 Some(0x696c77) ; 0x4078f2 0x4078f2 0x50a14f 0xe45649 0xc18401),
        )),
        scene: None,
    },
    Theme {
        id: "dracula",
        name: "Dracula",
        source: "Dracula and Alucard, from draculatheme.com",
        variants: Some((
            p!(0x282a36 0x2d2f3d 0x343746 0x44475a ; 0xf8f8f2 None ; 0xbd93f9 0x8be9fd 0x50fa7b 0xff5555 0xf1fa8c),
            p!(0xf4f0e0 0xfffbeb 0xfffdf5 0xcfcfde ; 0x1f1f1f Some(0x6c664b) ; 0x644ac9 0x036a96 0x14710a 0xcb3a2a 0x846e15),
        )),
        scene: None,
    },
    Theme {
        id: "catppuccin",
        name: "Catppuccin",
        source: "Mocha and Latte, from catppuccin.com",
        variants: Some((
            p!(0x1e1e2e 0x242536 0x313244 0x45475a ; 0xcdd6f4 Some(0xa6adc8) ; 0xcba6f7 0x89b4fa 0xa6e3a1 0xf38ba8 0xf9e2af),
            p!(0xe6e9ef 0xeff1f5 0xf8f9fb 0xccd0da ; 0x4c4f69 Some(0x6c6f85) ; 0x8839ef 0x1e66f5 0x40a02b 0xd20f39 0xdf8e1d),
        )),
        scene: None,
    },
    Theme {
        id: "tokyonight",
        name: "Tokyo Night",
        source: "Night and Day, from tokyonight.nvim",
        variants: Some((
            p!(0x1a1b26 0x1f2335 0x24283b 0x3b4261 ; 0xc0caf5 Some(0xa9b1d6) ; 0x7aa2f7 0x7aa2f7 0x9ece6a 0xf7768e 0xe0af68),
            p!(0xd0d5e3 0xe1e2e7 0xe9e9ed 0xc4c8da ; 0x3760bf Some(0x6172b0) ; 0x2e7de9 0x2e7de9 0x587539 0xf52a65 0x8c6c3e),
        )),
        scene: None,
    },
    Theme {
        id: "rosepine",
        name: "Rosé Pine",
        source: "Rosé Pine and Rosé Pine Dawn, from rosepinetheme.com",
        variants: Some((
            p!(0x191724 0x1f1d2e 0x26233a 0x403d52 ; 0xe0def4 Some(0x908caa) ; 0xebbcba 0x9ccfd8 0x31748f 0xeb6f92 0xf6c177),
            p!(0xf2e9e1 0xfaf4ed 0xfffaf3 0xdfdad9 ; 0x575279 Some(0x797593) ; 0xd7827e 0x56949f 0x286983 0xb4637a 0xea9d34),
        )),
        scene: None,
    },
    Theme {
        id: "nord",
        name: "Nord",
        source: "Polar Night and Snow Storm, from nordtheme.com",
        variants: Some((
            p!(0x2e3440 0x3b4252 0x434c5e 0x4c566a ; 0xeceff4 None ; 0x88c0d0 0x81a1c1 0xa3be8c 0xbf616a 0xebcb8b),
            p!(0xe5e9f0 0xeceff4 0xf8f9fb 0xd8dee9 ; 0x2e3440 Some(0x4c566a) ; 0x5e81ac 0x5e81ac 0xa3be8c 0xbf616a 0xebcb8b),
        )),
        scene: None,
    },
    Theme {
        id: "gruvbox",
        name: "Gruvbox",
        source: "Gruvbox dark and light, from gruvbox.vim",
        variants: Some((
            p!(0x282828 0x32302f 0x3c3836 0x504945 ; 0xebdbb2 Some(0xa89984) ; 0xfe8019 0x83a598 0xb8bb26 0xfb4934 0xfabd2f),
            p!(0xf2e5bc 0xfbf1c7 0xf9f5d7 0xd5c4a1 ; 0x3c3836 Some(0x7c6f64) ; 0xaf3a03 0x076678 0x79740e 0x9d0006 0xb57614),
        )),
        scene: None,
    },
    Theme {
        id: "solarized",
        name: "Solarized",
        source: "Solarized dark and light, by Ethan Schoonover",
        variants: Some((
            p!(0x002b36 0x073642 0x0b3d4a 0x1d4a55 ; 0x93a1a1 Some(0x839496) ; 0x268bd2 0x268bd2 0x859900 0xdc322f 0xb58900),
            p!(0xeee8d5 0xfdf6e3 0xfffbf0 0xe0dac6 ; 0x073642 Some(0x586e75) ; 0x268bd2 0x268bd2 0x859900 0xdc322f 0xb58900),
        )),
        scene: None,
    },
    Theme {
        id: "daybreak",
        name: "Daybreak",
        source: "Bento's cobalt and orange",
        variants: Some((
            p!(0x0a0f2e 0x10173f 0x18214f 0x2b356f ; 0xeef0ff Some(0xaab1da) ; 0xff9a55 0x6ea0ff 0x4fd39a 0xff7a70 0xf5c64a),
            p!(0xf7efe5 0xfcf6ee 0xffffff 0xe7d9c6 ; 0x1c1a2e Some(0x5a5670) ; 0xb8480a 0x1f4fd0 0x0d7a4a 0xc22f21 0x806000),
        )),
        scene: Some(Scene::Daybreak),
    },
    Theme {
        id: "tide",
        name: "Tide",
        source: "Deep water blues",
        variants: Some((
            p!(0x0a1a2e 0x0f2439 0x152e47 0x25435f ; 0xe6f2fb Some(0x9db6c9) ; 0x5cc8ff 0x5cc8ff 0x4fd3a4 0xff7d73 0xf2c96a),
            p!(0xe9f5fc 0xf3fafe 0xffffff 0xc9e1ef ; 0x0f2a3d Some(0x4a6577) ; 0x0a6fa8 0x0a6fa8 0x0d7a4a 0xc22f21 0x806000),
        )),
        scene: Some(Scene::Tide),
    },
    Theme {
        id: "ink",
        name: "Ink",
        source: "Violet on near black",
        variants: Some((
            p!(0x07060f 0x100e1c 0x191629 0x2c2743 ; 0xece8ff Some(0xa69fc6) ; 0xc58bff 0x7fb4ff 0x5fd3a8 0xff7a8f 0xf1c96b),
            p!(0xf4f0fb 0xfaf8fe 0xffffff 0xddd5ee ; 0x221a3a Some(0x5d547a) ; 0x7a3fd0 0x2f63d6 0x0d7a4a 0xc22f4a 0x806000),
        )),
        scene: Some(Scene::Ink),
    },
    Theme {
        id: "riso",
        name: "Riso",
        source: "Two ink print: coral on cream, ember on navy",
        variants: Some((
            p!(0x151a33 0x1b2140 0x222950 0x353e6b ; 0xf2ecdf Some(0xb0adbd) ; 0xff7a5c 0x8fb0ff 0x5fd3a0 0xff6a6a 0xf2c66a),
            p!(0xf5ecdb 0xfaf4e8 0xfffdf8 0xe2d5bd ; 0x23203a Some(0x5f5a70) ; 0xc8381f 0x2c4fb8 0x0d7a4a 0xb82a2a 0x806000),
        )),
        scene: Some(Scene::Riso),
    },
    Theme {
        id: "lava",
        name: "Lava",
        source: "A lava lamp in reds and ambers",
        variants: Some((
            p!(0x180d1c 0x211326 0x2b1a31 0x44294b ; 0xfbeef0 Some(0xc0a5b4) ; 0xff8a4c 0x7fb0ff 0x5fd3a0 0xff5f7f 0xf7c75f),
            p!(0xfbeee6 0xfdf6f1 0xffffff 0xeed7cb ; 0x2e1a22 Some(0x6f5560) ; 0xc2410c 0x2f63d6 0x0d7a4a 0xc2264f 0x806000),
        )),
        scene: Some(Scene::Lava),
    },
    Theme {
        id: "arcade",
        name: "Arcade",
        source: "Handheld greens",
        variants: Some((
            p!(0x0b1f14 0x10291b 0x163423 0x25503a ; 0xe6f5df Some(0x9dbb9f) ; 0x9be05a 0x6fc4ff 0x6cd47a 0xff7d6a 0xf0d060),
            p!(0xe6f2d6 0xf1f8e6 0xfbfdf5 0xc9dfb3 ; 0x15301f Some(0x4c6a53) ; 0x2f7a2a 0x1f63b8 0x1f7a3a 0xc22f21 0x806000),
        )),
        scene: Some(Scene::Arcade),
    },
    Theme {
        id: "acrylic",
        name: "Acrylic",
        source: "A paint pour in teal, magenta and gold",
        variants: Some((
            p!(0x0b2a3f 0x0f3148 0x153b55 0x26526f ; 0xf2f0e6 Some(0xa9bcc6) ; 0xf2b441 0x5fd0c8 0x4fd39a 0xff6f9d 0xf2b441),
            p!(0xf7f4ea 0xfcfaf3 0xffffff 0xe2dccb ; 0x12303f Some(0x4f6672) ; 0xc2256e 0x0b7f7a 0x0d7a4a 0xc22f21 0x8a6400),
        )),
        scene: Some(Scene::Acrylic),
    },
    Theme {
        id: "marble",
        name: "Marble",
        source: "Stone greys with a warm vein",
        variants: Some((
            p!(0x15161a 0x1b1d22 0x23252b 0x383b44 ; 0xeceae4 Some(0xa5a299) ; 0xd9b98a 0x7fb0e8 0x62c79a 0xf07a70 0xe6c46a),
            p!(0xf3efe7 0xf9f6f0 0xffffff 0xddd6c8 ; 0x24252a Some(0x62605a) ; 0x8a5a1c 0x2a5fb0 0x0d7a4a 0xc22f21 0x806000),
        )),
        scene: Some(Scene::Marble),
    },
    Theme {
        id: "oil",
        name: "Oil",
        source: "An oil slick on dark water",
        variants: Some((
            p!(0x050608 0x0c0e14 0x14171f 0x272c3a ; 0xeef0f6 Some(0x9aa1b5) ; 0x3fd6bd 0x7f9cff 0x8fd65a 0xf0609f 0xe8d45a),
            p!(0xf1f2f7 0xf8f9fc 0xffffff 0xd9dcea ; 0x161a26 Some(0x565c70) ; 0x0b7f72 0x2f55c8 0x3d7a16 0xc22f6a 0x806000),
        )),
        scene: Some(Scene::Oil),
    },
];

/// Bento's own colors as a palette, for a custom theme that starts from them.
const BENTO_VARIANTS: (Palette, Palette) = (
    p!(0x0e0d0b 0x161411 0x1d1b17 0x2a2722 ; 0xededed Some(0xa8a49b) ; 0xff8a3d 0x4da3ff 0x3fbf7f 0xff6b5e 0xf2c40d),
    p!(0xf2f1ed 0xf9f8f5 0xffffff 0xe2dfd8 ; 0x1d1a14 Some(0x575145) ; 0xb34a00 0x0f62d6 0x0d7a4a 0xc22f21 0x806000),
);

/// Theme `id`'s dark and light palettes; Bento's for an unknown id.
pub fn variants(id: &str) -> (Palette, Palette) {
    match &find(id).variants {
        Some((d, l)) => (*d, *l),
        None => BENTO_VARIANTS,
    }
}

/// Theme `id`'s moving background; none for a theme a person made or one without.
pub fn find_scene(id: &str) -> Option<Scene> {
    THEMES.iter().find(|t| t.id == id)?.scene
}

pub fn find(id: &str) -> &'static Theme {
    THEMES.iter().find(|t| t.id == id).unwrap_or(&THEMES[0])
}

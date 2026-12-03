import type { Config } from "tailwindcss";
import tailwindcssAnimate from "tailwindcss-animate";

export default {
	darkMode: ["class"],
	content: [
		"./src/**/*.{ts,tsx}",
		"./index.html",
	],
	safelist: ["border-border"],
	prefix: "",
	theme: {
		container: {
			center: true,
			padding: '2rem',
			screens: {
				'2xl': '1400px'
			}
		},
		extend: {
			fontFamily: {
				sans: ['Urbanist', 'Open Sans', 'system-ui', 'sans-serif'],
				heading: ['Wix Madefor Display', 'Urbanist', 'Open Sans', 'system-ui', 'sans-serif'],
				montserrat: ['Montserrat', 'sans-serif'],
				inter: ['Inter'],
				raleway: ['Raleway', 'sans-serif'],
			},
			fontSize: { '3xl': ['1.75rem', '2.25rem'] },
			letterSpacing: { tighter: '0', tight: '0', normal: '0', wide: '0', wider: '0', widest: '0' },
			boxShadow: { frame: 'var(--shadow-frame)' },
			colors: {
				'canvas': 'hsl(var(--canvas) / <alpha-value>)',
				'elevated': 'hsl(var(--elevated) / <alpha-value>)',
				'hover': 'hsl(var(--hover) / <alpha-value>)',
				'graphite': 'hsl(var(--graphite) / <alpha-value>)',
				'link': 'hsl(var(--link) / <alpha-value>)',
				'ice': 'hsl(var(--ice) / <alpha-value>)',
				'input-surface': 'hsl(var(--input-surface) / <alpha-value>)',
				'text-muted': 'hsl(var(--text-muted) / <alpha-value>)',
				'brand-sky': 'hsl(var(--brand-sky) / <alpha-value>)',
				'brand-steel': 'hsl(var(--brand-steel) / <alpha-value>)',
				'brand-slate': 'hsl(var(--brand-slate) / <alpha-value>)',
				'primary-hover': 'hsl(var(--primary-hover) / <alpha-value>)',
				success: { DEFAULT: 'hsl(var(--success) / <alpha-value>)', surface: 'hsl(var(--success-surface) / <alpha-value>)' },
				warning: { DEFAULT: 'hsl(var(--warning) / <alpha-value>)', surface: 'hsl(var(--warning-surface) / <alpha-value>)' },
				information: { DEFAULT: 'hsl(var(--information) / <alpha-value>)', surface: 'hsl(var(--information-surface) / <alpha-value>)' },
				'destructive-surface': 'hsl(var(--destructive-surface) / <alpha-value>)',

				border: 'hsl(var(--border) / <alpha-value>)',
				input: 'hsl(var(--input) / <alpha-value>)',
				ring: 'hsl(var(--ring) / <alpha-value>)',
				background: 'hsl(var(--background) / <alpha-value>)',
				foreground: 'hsl(var(--foreground) / <alpha-value>)',
				primary: {
					DEFAULT: 'hsl(var(--primary) / <alpha-value>)',
					foreground: 'hsl(var(--primary-foreground) / <alpha-value>)'
				},
				secondary: {
					DEFAULT: 'hsl(var(--secondary) / <alpha-value>)',
					foreground: 'hsl(var(--secondary-foreground) / <alpha-value>)'
				},
				destructive: {
					DEFAULT: 'hsl(var(--destructive) / <alpha-value>)',
					foreground: 'hsl(var(--destructive-foreground) / <alpha-value>)'
				},
				muted: {
					DEFAULT: 'hsl(var(--muted) / <alpha-value>)',
					foreground: 'hsl(var(--muted-foreground) / <alpha-value>)'
				},
				accent: {
					DEFAULT: 'hsl(var(--accent) / <alpha-value>)',
					foreground: 'hsl(var(--accent-foreground) / <alpha-value>)'
				},
				popover: {
					DEFAULT: 'hsl(var(--popover) / <alpha-value>)',
					foreground: 'hsl(var(--popover-foreground) / <alpha-value>)'
				},
				card: {
					DEFAULT: 'hsl(var(--card) / <alpha-value>)',
					foreground: 'hsl(var(--card-foreground) / <alpha-value>)'
				},
				sidebar: {
					DEFAULT: 'hsl(var(--sidebar-background) / <alpha-value>)',
					foreground: 'hsl(var(--sidebar-foreground) / <alpha-value>)',
					primary: 'hsl(var(--sidebar-primary) / <alpha-value>)',
					'primary-foreground': 'hsl(var(--sidebar-primary-foreground) / <alpha-value>)',
					accent: 'hsl(var(--sidebar-accent) / <alpha-value>)',
					'accent-foreground': 'hsl(var(--sidebar-accent-foreground) / <alpha-value>)',
					'accent-hover': 'hsl(var(--sidebar-accent-hover) / <alpha-value>)',
					border: 'hsl(var(--sidebar-border) / <alpha-value>)',
					ring: 'hsl(var(--sidebar-ring) / <alpha-value>)',
					active: 'hsl(var(--sidebar-active) / <alpha-value>)',
					'active-foreground': 'hsl(var(--sidebar-active-foreground) / <alpha-value>)'
				}
			},
			borderRadius: {
				lg: 'var(--radius)',
				md: 'calc(var(--radius) - 2px)',
				sm: 'calc(var(--radius) - 4px)'
			},
			keyframes: {
				'accordion-down': {
					from: {
						height: '0'
					},
					to: {
						height: 'var(--radix-accordion-content-height)'
					}
				},
				'accordion-up': {
					from: {
						height: 'var(--radix-accordion-content-height)'
					},
					to: {
						height: '0'
					}
				}
			},
			animation: {
				'accordion-down': 'accordion-down 0.2s ease-out',
				'accordion-up': 'accordion-up 0.2s ease-out',
				'spin-slow': 'spin 3s linear infinite'
			}
		}
	},
	plugins: [tailwindcssAnimate],
} satisfies Config;

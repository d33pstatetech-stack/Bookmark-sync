/**
 * Automatic bookmark categorization by hostname and title keywords.
 * Users can override any bookmark's category in the UI; overrides persist in SQLite.
 */

export const CATEGORIES = [
  'Development',
  'Design',
  'AI & Data',
  'Productivity',
  'News & Reading',
  'Reference',
  'Media',
  'Finance',
  'Shopping',
  'Social',
  'General',
];

const RULES = [
  {
    category: 'AI & Data',
    domains: [
      'openai.com', 'anthropic.com', 'huggingface.co', 'kaggle.com', 'arxiv.org',
      'deepmind.google', 'ai.google.dev', 'colab.research.google.com', 'wandb.ai',
      'replicate.com', 'ollama.com', 'langchain.com', 'perplexity.ai',
    ],
    keywords: ['machine learning', 'llm', 'neural', 'ai studio', 'embedding', 'dataset', 'transformer', 'notebook', 'gemini', 'claude', 'gpt'],
  },
  {
    category: 'Development',
    domains: [
      'github.com', 'gitlab.com', 'stackoverflow.com', 'npmjs.com', 'pypi.org',
      'crates.io', 'developer.mozilla.org', 'web.dev', 'css-tricks.com', 'vercel.com',
      'netlify.com', 'cloudflare.com', 'docker.com', 'kubernetes.io', 'postgresql.org',
      'sqlite.org', 'nodejs.org', 'python.org', 'typescriptlang.org', 'react.dev',
      'vuejs.org', 'svelte.dev', 'rust-lang.org', 'go.dev', 'codepen.io', 'jsfiddle.net',
      'replit.com', 'codesandbox.io', 'linear.app', 'sentry.io', 'supabase.com',
      'developer.chrome.com', 'extensionworkshop.com', 'caniuse.com', 'localhost',
    ],
    keywords: ['api', 'docs', 'sdk', 'cli', 'github', 'repo', 'terminal', 'git', 'sql', 'css', 'html', 'javascript', 'typescript', 'python', 'rust', 'debug', 'deploy', 'server', 'manifest'],
  },
  {
    category: 'Design',
    domains: [
      'figma.com', 'dribbble.com', 'behance.net', 'coolors.co', 'fonts.google.com',
      'lucide.dev', 'heroicons.com', 'unsplash.com', 'pexels.com', 'colorhunt.co',
      'typewolf.com', 'radix-ui.com', 'framer.com', 'webflow.com', 'canva.com',
      'awwwards.com', 'mobbin.com', 'realtimecolors.com', 'oklch.com',
    ],
    keywords: ['figma', 'typography', 'palette', 'icon', 'ui kit', 'wireframe', 'design system', 'font', 'svg', 'color'],
  },
  {
    category: 'Productivity',
    domains: [
      'notion.so', 'obsidian.md', 'todoist.com', 'ticktick.com', 'trello.com',
      'asana.com', 'slack.com', 'discord.com', 'calendar.google.com', 'docs.google.com',
      'sheets.google.com', 'drive.google.com', 'mail.google.com', 'zoom.us', 'cal.com',
      'raycast.com', '1password.com', 'bitwarden.com', 'excalidraw.com', 'miro.com',
    ],
    keywords: ['calendar', 'notes', 'tasks', 'workspace', 'meeting', 'mail', 'kanban', 'password', 'whiteboard', 'sheet', 'email'],
  },
  {
    category: 'News & Reading',
    domains: [
      'news.ycombinator.com', 'theverge.com', 'arstechnica.com', 'techcrunch.com',
      'wired.com', 'nytimes.com', 'theguardian.com', 'bbc.com', 'reuters.com',
      'apnews.com', 'substack.com', 'medium.com', 'lobste.rs', 'stratechery.com',
      'bloomberg.com', 'economist.com', 'npr.org', 'longreads.com', 'pocket.com',
      'raindrop.io', 'smashingmagazine.com',
    ],
    keywords: ['news', 'blog', 'newsletter', 'article', 'digest', 'essay', 'journal', 'magazine', 'post'],
  },
  {
    category: 'Reference',
    domains: [
      'wikipedia.org', 'wikimedia.org', 'archive.org', 'wolframalpha.com',
      'merriam-webster.com', 'britannica.com', 'ietf.org', 'w3.org', 'whatwg.org',
      'rfc-editor.org', 'unicode.org', 'goodreads.com', 'scholar.google.com',
    ],
    keywords: ['wiki', 'specification', 'rfc', 'standard', 'dictionary', 'encyclopedia', 'cheatsheet', 'cheat sheet', 'manual', 'guide', 'handbook'],
  },
  {
    category: 'Media',
    domains: [
      'youtube.com', 'youtu.be', 'vimeo.com', 'twitch.tv', 'spotify.com',
      'music.apple.com', 'soundcloud.com', 'netflix.com', 'letterboxd.com',
      'imdb.com', 'plex.tv', 'overcast.fm', 'pocketcasts.com', 'bandcamp.com',
    ],
    keywords: ['video', 'podcast', 'music', 'playlist', 'watch', 'stream', 'movie', 'radio', 'audio'],
  },
  {
    category: 'Finance',
    domains: [
      'stripe.com', 'chase.com', 'fidelity.com', 'vanguard.com', 'schwab.com',
      'mint.intuit.com', 'ynab.com', 'finance.yahoo.com', 'tradingview.com',
      'coinbase.com', 'mercury.com', 'wise.com', 'paypal.com', 'irs.gov',
    ],
    keywords: ['bank', 'invest', 'budget', 'tax', 'invoice', 'payroll', 'stock', 'portfolio', 'ledger', 'accounting'],
  },
  {
    category: 'Shopping',
    domains: [
      'amazon.com', 'ebay.com', 'etsy.com', 'target.com', 'bestbuy.com',
      'apple.com', 'ikea.com', 'bhphotovideo.com', 'newegg.com', 'wirecutter.com',
      'rei.com', 'patagonia.com', 'uniqlo.com',
    ],
    keywords: ['shop', 'store', 'cart', 'buy', 'deal', 'review', 'price', 'gear'],
  },
  {
    category: 'Social',
    domains: [
      'reddit.com', 'x.com', 'twitter.com', 'bsky.app', 'mastodon.social',
      'linkedin.com', 'instagram.com', 'threads.net', 'facebook.com', 'pinterest.com',
    ],
    keywords: ['community', 'forum', 'thread', 'social', 'profile', 'feed'],
  },
];

export function extractDomain(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const cleaned = rawUrl.replace(/[\t\r\n]/g, '').replace(/^[\u0000-\u0020]+/, '').slice(0, 8192);
    const parsed = new URL(cleaned);
    return parsed.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

export function inferCategory(rawUrl, title = '') {
  const safeUrl = typeof rawUrl === 'string' ? rawUrl.slice(0, 8192) : '';
  const safeTitle = typeof title === 'string' ? title.slice(0, 1000) : '';
  const host = extractDomain(safeUrl);
  const haystack = `${host} ${safeUrl} ${safeTitle}`.toLowerCase();

  for (const rule of RULES) {
    if (host && rule.domains.some((d) => host === d || host.endsWith(`.${d}`))) {
      return rule.category;
    }
  }
  for (const rule of RULES) {
    if (rule.keywords.some((kw) => haystack.includes(kw))) {
      return rule.category;
    }
  }
  return 'General';
}

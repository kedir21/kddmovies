/**
 * KD Movies — Open-Source Server Configuration
 *
 * No `.env` file is required. Edit these defaults directly for self-hosting,
 * or override any value using your platform's runtime environment variables
 * (e.g., TMDB_API_KEY, MOVIEBOX_HOST, PORT).
 */
export interface AppConfig {
  /** TMDB v3 API key (optional here if TMDB_API_KEY is set in runtime env) */
  tmdbApiKey: string;
  /** Primary MovieBox H5 host */
  movieboxHost: string;
  /** Ordered failover pool of MovieBox H5 mirror hosts */
  movieboxHosts: string[];
  /** Mobile/TV Internal BFF edge cluster URLs */
  movieboxMobileHosts: string[];
  /** Optional override for MovieBox Mobile BFF gateway signing secret */
  movieboxGatewaySecret: string;
  /** Upstream request timeout in milliseconds */
  requestTimeoutMs: number;
  /** Server port fallback when PORT env var is unset */
  port: number;
  /** Allowed CORS origins for decoupled frontend deployments (e.g. Vercel -> separate backend) */
  corsOrigins: string[];
}

export const appConfig: AppConfig = {
  tmdbApiKey: '',
  movieboxHost: 'moviebox.ph',
  movieboxHosts: [
    'moviebox.ph',
    'movie-box.co',
    'movieboxonline.net',
    'movieboxhd.net',
    '123moviesfree.club',
    'sflix.film',
    'netnaija.film',
  ],
  movieboxMobileHosts: [
    'https://apig.inmoviebox.com',
    'https://api6.aoneroom.com',
    'https://api5.aoneroom.com',
    'https://api4.aoneroom.com',
    'https://api4sg.aoneroom.com',
    'https://api3.aoneroom.com',
    'https://api6sg.aoneroom.com',
    'https://api.inmoviebox.com',
  ],
  movieboxGatewaySecret: '',
  requestTimeoutMs: 20000,
  port: 3000,
  corsOrigins: ['*'],
};

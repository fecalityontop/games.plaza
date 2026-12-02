
# games.plaza
A simple (admittably somewhat vibecoded) unblocked games site for my school (and maybe you guys!)
**IF YOU JUST WANT TO PLAY: https://g.ubgs.workers.dev/**

The main branch of the repo contains the site base as well as the game info but NOT the games themselves! Those are to be hosted in games.7z in the [Discord server](https://discord.gg/2xp3YZf9uV)

All game files over 25mb are split to abide by Cloudflare worker limits, and they are combined at runtime using sw.js

## Running

To test locally (works without a Cloudflare worker) first clone the repo

    git clone https://github.com/fecalityontop/games.plaza.git
Then, download games.7z and put the games/ folder into the root of the repo.
Finally, run the "worker"

    npx wrangler dev
There you go! It's now running and you can play!
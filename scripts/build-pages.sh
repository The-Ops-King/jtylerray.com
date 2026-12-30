#!/usr/bin/env bash
set -euo pipefail

# Build the pages that live in hero-lab/ and put them where the site
# serves them from.
#
#   / and /new-home  ← hero-lab/dist-new-home  → public/new-home
#   /card            ← hero-lab/dist-card      → public/card
#   /apply           ← hero-lab/dist-apply     → public/apply
#   /research        ← hero-lab/dist-research  → public/research
#   /client-onboarding ← hero-lab/dist-client-onboarding → public/client-onboarding
#   /lander          ← hero-lab/dist-lander   → public/lander
#
# This was a copy-paste step for a while, and a failed build still left the
# previous bundle sitting in public/ looking like a successful one. `set -e`
# means a build that fails stops here instead.
#
#   ./scripts/build-pages.sh

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root/hero-lab"

[ -d node_modules ] || npm ci

npm run build          # the page
npm run build:card     # the card
npm run build:apply    # the closer application
npm run build:research # the market research form
npm run build:onboarding # the client onboarding checklist
npm run build:lander   # the quiz

for target in new-home card apply research client-onboarding lander; do
  src="$root/hero-lab/dist-$target"
  dest="$root/public/$target"
  [ -d "$src" ] || { echo "missing $src"; exit 1; }
  rm -rf "$dest"
  cp -R "$src" "$dest"
  echo "→ public/$target"
done

echo
echo "Built. Commit public/new-home, public/card, public/apply, public/research, public/client-onboarding and public/lander, then push to deploy."

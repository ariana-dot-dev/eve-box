# Release `@boatdev/eve`

A maintainer publishes from a local computer. Agents and CI do not publish.

```bash
git checkout main && git pull --ff-only origin main
npm whoami                       # log in first if this fails
npm ci
npm run e2e                      # needs BOAT_API_KEY in .env; must end with "0 failed"
npm pack --dry-run               # the package holds dist/ and README.md only
npm publish --access public
npm view @boatdev/eve version
```

After the first release of `@boatdev/eve`, mark the old package:

```bash
npm deprecate @asciidev/eve-box "Renamed to @boatdev/eve. It needs Eve 1.x: see https://docs.boat.dev/integrations/eve"
```

`@asciidev/eve-box` 0.1.6 stays on npm for Eve 0.x apps. It gets no new version: Eve 1.x removed the interface that it implements.

import path from "path";
import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";

// Unit tests (MEM admin integration): jsdom + React Testing Library.
// This app pins react/react-dom 19.2.0 in its own node_modules, while the React libraries it uses
// (react-query, react-router, Testing Library…) are hoisted to the workspace root next to
// react 19.2.6 and load it natively. Tests point "react"/"react-dom" at the root copy so there is
// exactly one React (the build keeps using this app's copy through vite's dedupe). @radix-ui is
// installed in this app's node_modules: it is inlined so the alias applies to it too.
const root = (m: string) => path.resolve(__dirname, "../../node_modules", m);

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: "jsdom",
      include: ["src/**/*.test.{ts,tsx}"],
      alias: [
        { find: /^react$/, replacement: root("react") },
        { find: /^react\/(.*)$/, replacement: `${root("react")}/$1` },
        { find: /^react-dom$/, replacement: root("react-dom") },
        { find: /^react-dom\/(.*)$/, replacement: `${root("react-dom")}/$1` },
      ],
      server: { deps: { inline: [/@radix-ui/] } },
    },
  }),
);

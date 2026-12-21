// Wrangler bundles an imported HTML file as its text.
declare module '*.html' {
  const html: string

  export default html
}

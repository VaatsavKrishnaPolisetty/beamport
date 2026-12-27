'use strict';

const ATTRS = 'href|src|action|poster|formaction|data-src|data-href|background';

function rewriteRootUrl(url, prefix) {
  if (typeof url !== 'string') return url;
  if (!url.startsWith('/') || url.startsWith('//')) return url;
  if (url === prefix || url.startsWith(`${prefix}/`)) return url;
  return `${prefix}${url}`;
}

function rewriteLocation(value, prefix) {
  const mapOne = (item) => rewriteRootUrl(item, prefix);
  return Array.isArray(value) ? value.map(mapOne) : mapOne(value);
}

function rewriteCookie(cookie, prefix) {
  return String(cookie).replace(/Path=\/(?=\s*(?:;|$))/gi, `Path=${prefix}/`);
}

function bridgeScript(prefix) {
  return `<script data-beamport="1">(function(){
    var prefix = ${JSON.stringify(prefix)};
    function map(u) {
      if (typeof u !== "string") return u;
      if (u.charAt(0) === "/" && u.charAt(1) !== "/" && u !== prefix && u.indexOf(prefix + "/") !== 0) return prefix + u;
      return u;
    }
    if (window.fetch) {
      var origFetch = window.fetch;
      window.fetch = function (input, init) {
        if (typeof input === "string") input = map(input);
        else if (input && typeof input.url === "string") {
          try { input = new Request(map(input.url), input); } catch (e) {}
        }
        return origFetch.call(this, input, init);
      };
    }
    var origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function () {
      var args = Array.prototype.slice.call(arguments);
      args[1] = map(args[1]);
      return origOpen.apply(this, args);
    };
  })();</script>`;
}

function rewriteHtml(html, tunnelId) {
  const prefix = `/t/${tunnelId}`;
  const attrRe = new RegExp(`\\b(${ATTRS})\\s*=\\s*(["'])(\\/[^"']*)\\2`, 'gi');

  let out = String(html).replace(attrRe, (match, attr, quote, url) => {
    const next = rewriteRootUrl(url, prefix);
    if (next === url) return match;
    return `${attr}=${quote}${next}${quote}`;
  });

  out = out.replace(/\bsrcset\s*=\s*(["'])([^"']*)\1/gi, (match, quote, value) => {
    const rewritten = value.split(',').map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return part;
      const pieces = trimmed.split(/\s+/);
      pieces[0] = rewriteRootUrl(pieces[0], prefix);
      return pieces.join(' ');
    }).join(', ');
    return `srcset=${quote}${rewritten}${quote}`;
  });

  out = out.replace(/url\(\s*(['"]?)(\/[^'")]+)\1\s*\)/gi, (match, quote, url) => {
    const next = rewriteRootUrl(url, prefix);
    if (next === url) return match;
    return `url(${quote}${next}${quote})`;
  });

  const snippet = bridgeScript(prefix);
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head[^>]*>/i, (match) => `${match}${snippet}`);
  } else {
    out = snippet + out;
  }
  return out;
}

function rewriteCss(css, tunnelId) {
  const prefix = `/t/${tunnelId}`;
  let out = String(css).replace(/url\(\s*(['"]?)(\/[^'")]+)\1\s*\)/gi, (match, quote, url) => {
    const next = rewriteRootUrl(url, prefix);
    if (next === url) return match;
    return `url(${quote}${next}${quote})`;
  });
  out = out.replace(/(@import\s+)(["'])(\/[^"']+)\2/gi, (match, at, quote, url) => {
    const next = rewriteRootUrl(url, prefix);
    if (next === url) return match;
    return `${at}${quote}${next}${quote}`;
  });
  return out;
}

module.exports = {
  rewriteRootUrl,
  rewriteLocation,
  rewriteCookie,
  rewriteHtml,
  rewriteCss,
};

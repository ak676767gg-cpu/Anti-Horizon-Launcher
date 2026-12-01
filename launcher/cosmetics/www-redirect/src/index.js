// www.anti-horizon.com goes to anti-horizon.com: the site, Google sign-in and the store all live there.
export default {
  fetch(request) {
    const url = new URL(request.url);
    return Response.redirect(`https://anti-horizon.com${url.pathname}${url.search}`, 301);
  },
};

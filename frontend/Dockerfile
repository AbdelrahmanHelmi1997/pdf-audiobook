# Frontend: the static site (HTML, CSS, JavaScript) served by nginx on port 80.
# nginx also forwards /api/ to the backend container, so the browser talks to one address.
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY security-headers.conf proxy-backend.conf /etc/nginx/snippets/
COPY robots.txt /usr/share/nginx/html/
COPY *.html /usr/share/nginx/html/
COPY css /usr/share/nginx/html/css
COPY js /usr/share/nginx/html/js
COPY fonts /usr/share/nginx/html/fonts
COPY icons /usr/share/nginx/html/icons
COPY samples /usr/share/nginx/html/samples
COPY vendor /usr/share/nginx/html/vendor
COPY manifest.webmanifest sw.js /usr/share/nginx/html/

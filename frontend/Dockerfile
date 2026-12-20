# Frontend: the static site (HTML, CSS, JavaScript) served by nginx on port 80.
# nginx also forwards /api/ to the backend container, so the browser talks to one address.
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html /usr/share/nginx/html/
COPY css /usr/share/nginx/html/css
COPY js /usr/share/nginx/html/js

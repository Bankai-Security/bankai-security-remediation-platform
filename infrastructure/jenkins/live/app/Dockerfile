FROM python:3.13-alpine
ARG APP_SHA
ARG NO_READY=0
ENV APP_SHA=${APP_SHA} NO_READY=${NO_READY}
COPY server.py /server.py
USER 65534
EXPOSE 8080
CMD ["python3", "/server.py"]

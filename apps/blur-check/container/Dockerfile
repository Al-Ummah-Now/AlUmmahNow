# The check of videos for women (wiki AUN-BLUR-WOMEN), linux/amd64, processor only.
# The models are fetched at fixed versions while building; the finished image needs no internet.
FROM python:3.13-slim@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f AS models
WORKDIR /build
COPY requirements.txt requirements-build.txt export.py ./
RUN pip install --no-cache-dir -r requirements-build.txt
RUN HF_HOME=/tmp/hf python export.py /models && rm -rf /tmp/hf

FROM python:3.13-slim@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY --from=models /models /models
COPY check.py measure.py picture.py server.py video.py test_check.py test_picture.py test_video.py steps.npz LICENCES.md ./
USER nobody
EXPOSE 8080
CMD ["python", "server.py"]

(function () {
  let lastVideoKey = null;
  let lastThumbnail = null;

  setInterval(() => {
    const player = document.getElementById("movie_player");
    if (!player?.getVideoData || !player?.getDuration) return;

    try {
      const { video_id, title, author } = player.getVideoData();
      const duration = player.getDuration();

      if (!video_id) return;

      const videoKey = `${video_id}|${title}`;
      // YouTube Music rebuilds the player at its 616px mobile breakpoint, dropping the animated cover.
      const thumbnail = document.getElementById("thumbnail");
      if (videoKey !== lastVideoKey || thumbnail !== lastThumbnail) {
        lastVideoKey = videoKey;
        lastThumbnail = thumbnail;
        document.dispatchEvent(
          new CustomEvent("bls-send-player-time", {
            detail: {
              videoId: video_id,
              song: title,
              artist: author,
              duration,
            },
          })
        );
      }
    } catch {}
  }, 250);
})();

// Loaded with a relative <script src>: proves that scripts next to the document run in the canvas.
document.addEventListener('DOMContentLoaded', function () {
  var marker = document.createElement('div');
  marker.id = 'appjs-marker';
  marker.textContent = 'app.js ran';
  document.body.appendChild(marker);
});

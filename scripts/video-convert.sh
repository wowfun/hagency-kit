#!/usr/bin/env bash
set -euo pipefail

# --- Defaults ---
INPUT_FMT="mov"
OUTPUT_FMT="mp4"
QUALITY="medium"
JOBS=""
OUTPUT_DIR=""
SOURCE_DIR=""
FORCE=false

# --- CRF presets ---
get_crf() {
  case "$1" in
    low)    echo 28 ;;
    medium) echo 23 ;;
    high)   echo 18 ;;
    *)      echo "" ;;
  esac
}

# --- Supported formats ---
VALID_INPUT="mov avi mkv webm flv wmv"
VALID_OUTPUT="mp4 mkv webm gif"

usage() {
  cat <<'EOF'
Usage: video-convert.sh [OPTIONS]

Batch convert video files using ffmpeg.

Options:
  -i FORMAT    Input format (default: mov)
               Supported: mov, avi, mkv, webm, flv, wmv
  -o FORMAT    Output format (default: mp4)
               Supported: mp4, mkv, webm, gif
  -q PRESET    Quality preset: low, medium, high (default: medium)
               low    → crf 28 (small file, fast)
               medium → crf 23 (balanced)
               high   → crf 18 (high quality, large file)
  -j N         Number of parallel jobs (default: CPU core count)
  -d DIR       Output directory (default: same as source)
  -s DIR       Source directory (default: current directory)
  -f           Force overwrite existing files
  -h           Show this help message

Examples:
  video-convert.sh                        # .mov → .mp4 in current dir
  video-convert.sh -i avi -o mp4          # .avi → .mp4
  video-convert.sh -q high -j 4 -d out/   # high quality, 4 jobs, output to out/
  video-convert.sh -s ~/Videos -o mkv     # convert all .mov in ~/Videos to .mkv
  video-convert.sh -f                     # force overwrite
EOF
  exit 0
}

die() {
  echo "Error: $1" >&2
  exit 1
}

# --- Parse args ---
while getopts "i:o:q:j:d:s:fh" opt; do
  case $opt in
    i) INPUT_FMT="$OPTARG" ;;
    o) OUTPUT_FMT="$OPTARG" ;;
    q) QUALITY="$OPTARG" ;;
    j) JOBS="$OPTARG" ;;
    d) OUTPUT_DIR="$OPTARG" ;;
    s) SOURCE_DIR="$OPTARG" ;;
    f) FORCE=true ;;
    h) usage ;;
    *) die "Unknown option. Use -h for help." ;;
  esac
done

# --- Validate ---
command -v ffmpeg >/dev/null 2>&1 || die "ffmpeg is not installed."

INPUT_FMT="${INPUT_FMT#.}"
OUTPUT_FMT="${OUTPUT_FMT#.}"

if [[ ! " $VALID_INPUT " =~ " $INPUT_FMT " ]]; then
  die "Unsupported input format: $INPUT_FMT (valid: $VALID_INPUT)"
fi

if [[ ! " $VALID_OUTPUT " =~ " $OUTPUT_FMT " ]]; then
  die "Unsupported output format: $OUTPUT_FMT (valid: $VALID_OUTPUT)"
fi

CRF=$(get_crf "$QUALITY")
if [[ -z "$CRF" ]]; then
  die "Invalid quality preset: $QUALITY (valid: low, medium, high)"
fi

[[ -z "$SOURCE_DIR" ]] && SOURCE_DIR="."
[[ -z "$OUTPUT_DIR" ]] && OUTPUT_DIR="$SOURCE_DIR"

[[ -d "$SOURCE_DIR" ]] || die "Source directory not found: $SOURCE_DIR"
mkdir -p "$OUTPUT_DIR"

[[ -z "$JOBS" ]] && JOBS=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)

# --- Collect files ---
shopt -s nullglob nocaseglob
files=("$SOURCE_DIR"/*."$INPUT_FMT")
shopt -u nullglob nocaseglob

if [[ ${#files[@]} -eq 0 ]]; then
  echo "No .$INPUT_FMT files found in $SOURCE_DIR"
  exit 0
fi

# --- Stream-copy compatible container pairs ---
can_stream_copy() {
  local a="$1" b="$2"
  [[ "$a" == "$b" ]] && return 0
  # mov ↔ mp4 share the same codec support (h264/h265 + aac)
  { [[ "$a" == "mov" && "$b" == "mp4" ]] || [[ "$a" == "mp4" && "$b" == "mov" ]]; } && return 0
  return 1
}

# Resolve output names before starting workers.
destinations=()
for src in "${files[@]}"; do
  filename="${src##*/}"
  dst="$OUTPUT_DIR/${filename%.*}.$OUTPUT_FMT"
  destinations+=("$dst")
done
# Bash's escaped representation keeps filenames with newlines on one sort record.
duplicate=$(printf '%q\n' "${destinations[@]}" | LC_ALL=C sort | uniq -d)
[[ -z "$duplicate" ]] || die "Multiple inputs would write $duplicate"
[[ "$JOBS" =~ ^[1-9][0-9]*$ ]] || die "Parallel job count must be a positive integer"

convert_one() (
  local idx="$1" src="$2" dst="$3"
  local staged palette muxer
  local -a codec no_target_directory
  if [[ -e "$dst" || -L "$dst" ]]; then
    if [[ "$FORCE" != true ]]; then
      echo "[$idx/$total] SKIP: $dst already exists"
      exit 0
    fi
    [[ ! "$src" -ef "$dst" ]] || die "Input and output are the same file: $src"
    [[ ! -d "$dst" ]] || die "Output is a directory: $dst"
  fi

  staged=$(mktemp "$OUTPUT_DIR/.hgc-video.XXXXXX")
  palette=""
  trap 'rm -f -- "$staged"; if [[ -n "$palette" ]]; then rm -f -- "$palette"; fi' EXIT
  case "$OUTPUT_FMT" in
    webm) muxer=webm; codec=(-c:v libvpx-vp9 -crf "$CRF" -b:v 0 -c:a libopus) ;;
    mkv) muxer=matroska; codec=(-c:v libx264 -crf "$CRF" -c:a aac -b:a 128k) ;;
    mp4) muxer=mp4; codec=(-c:v libx264 -crf "$CRF" -c:a aac -b:a 128k) ;;
    gif) muxer=gif ;;
  esac

  if [[ "$OUTPUT_FMT" == "gif" ]]; then
    palette=$(mktemp "$OUTPUT_DIR/.hgc-palette.XXXXXX")
    ffmpeg -nostdin -loglevel error -y -i "$src" -vf "fps=15,palettegen" -frames:v 1 -c:v png -f image2 "$palette" &&
      ffmpeg -nostdin -loglevel error -y -i "$src" -c:v png -f image2 -i "$palette" \
        -lavfi "fps=15 [x]; [x][1:v] paletteuse" -f gif "$staged" ||
      die "[$idx/$total] conversion failed: $src"
  else
    if [[ "$QUALITY" == "high" ]] && can_stream_copy "$INPUT_FMT" "$OUTPUT_FMT"; then
      codec=(-c copy)
    fi
    ffmpeg -nostdin -loglevel error -y -i "$src" "${codec[@]}" -f "$muxer" "$staged" ||
      die "[$idx/$total] conversion failed: $src"
  fi

  [[ ! -d "$dst" ]] || die "Output is a directory: $dst"
  if [[ "$OSTYPE" == linux* ]]; then
    no_target_directory=(-T)
  else
    no_target_directory=()
  fi
  if [[ "$FORCE" == true ]]; then
    mv -f "${no_target_directory[@]}" -- "$staged" "$dst" || die "Could not publish $dst"
  else
    ln "${no_target_directory[@]}" -- "$staged" "$dst" || die "Could not publish $dst"
  fi
  echo "[$idx/$total] DONE: $dst"
)

total=${#files[@]}
pids=()
failed=0
for i in "${!files[@]}"; do
  convert_one "$((i + 1))" "${files[$i]}" "${destinations[$i]}" &
  pids+=($!)
  if [[ ${#pids[@]} -ge $JOBS ]]; then
    wait "${pids[0]}" || failed=1
    pids=("${pids[@]:1}")
  fi
done
for pid in "${pids[@]}"; do
  wait "$pid" || failed=1
done
echo "Processed $total file(s)."
exit "$failed"

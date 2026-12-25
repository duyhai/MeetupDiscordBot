#!/usr/bin/env bash
# Looks through a built copy of the page previews for anything that looks
# like real data, before CI publishes it (the copy is public). Every text
# file in the folder is read, not only the pages: text from a story, from
# storybook/.storybook/preview.ts or from storybook/stories/page.ts ends up
# in Storybook's bundles under assets/.
#
# This is the second look. storybook/prerender.ts fails the build on the
# same rules with other code (storybook/checks.ts); this one is plain grep,
# so a mistake in one of the two is caught by the other.
#
#   bash scripts/check-previews-public.sh [folder] [allowed-numbers file]
#
# Fails (exit 1) on: an email address (also written with &#64; &amp;#64;
# %40 [at] or the wide at-sign), a Discord bot token, a key that says what
# it is (sk_live_, ghp_, github_pat_, xoxb-), a login token (eyJ...), a
# phone number with separators, a path under /Users/ or /home/, 17 or more
# digits in a row (a Discord id) anywhere, also glued to letters; and in our
# own output (page/,
# assets/, index.json, index.html, iframe.html) any number of 8 to 16 digits
# that is not listed in storybook/made-up-numbers.txt. The map library
# (leaflet.*) is not ours and holds no data.
# Everything is looked for twice: in the text as it is, and with its percent
# escapes decoded, also what was encoded more than once.
#
# Every file is read as text, NUL bytes or not. The only files that are not
# text are Storybook's own fonts (sb-common-assets/nunito-sans-*.woff2);
# any other kind of file, a NUL byte in a text file, and a .br, .gz or .map
# file each fail: nothing publishes those.
#
# A look that breaks (a tool that stops, a file or folder that cannot be
# read) fails too: it found nothing because it did not look.
set -uo pipefail
# Bytes, not a language's letters: the same answer on every machine.
export LC_ALL=C

here="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$here/storybook/storybook-static}"
ALLOWED="${2:-$here/storybook/made-up-numbers.txt}"

if [ ! -f "$OUT/index.json" ] || [ ! -d "$OUT/page" ]; then
  echo "::error title=No built previews to check::$OUT has no index.json and page/ folder."
  exit 1
fi
if [ ! -f "$ALLOWED" ]; then
  echo "::error title=No list of allowed numbers::$ALLOWED is missing."
  exit 1
fi
cd "$OUT" || exit 1
OUT_FULL="$PWD"

END='[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
problems=""
add() { problems="${problems}${1}"$'\n'; }
broken() {
  echo "::error title=The previews could not be checked::$1 did not work, so nobody knows whether the built previews hold real data. They are not published like this."
  exit 1
}
# grep, without NUL bytes in its answer. It says 0 for "found" and 1 for
# "nothing there"; anything else means that it did not look everywhere.
# Always used as `x=$(scan ...) || broken "..."` (pipefail is on).
scan() { { grep "$@"; [ $? -le 1 ]; } | tr -d '\000'; }

# What the folder may hold: text, and Storybook's own fonts. A font is not
# read, so nothing else may pass as one (name, folder and first bytes).
files=$(find . -type f) || broken "Listing the files"
count=0
while IFS= read -r file; do
  count=$((count + 1))
  case "$file" in
    ./sb-common-assets/nunito-sans-*.woff2)
      [ "$(head -c 4 "$file")" = "wOF2" ] || add "$file: named like a font but is not one"
      ;;
    *.html|*.js|*.json|*.css|*.svg)
      # A NUL byte must never be a way to have a file passed over: said
      # here, and the file is read as text below all the same (grep -a).
      if ! tr -d '\000' < "$file" | cmp -s - "$file"; then
        add "$file: has a NUL byte in it, which text never has"
      fi
      ;;
    *)
      add "$file: not a kind of file the previews publish (text, or one of Storybook's own fonts)"
      ;;
  esac
done <<< "$files"

# The patterns, for anywhere in the folder. -a: every file is text, whatever
# is in it.
AT='(&(amp;)?(#0*64|#[xX]0*40|commat);|%40|'$'\357\274\240'')'
allowed=$(sed -e 's/#.*//' -e 's/[[:space:]]//g' "$ALLOWED" | scan -E '^[0-9]+$') || broken "Reading the list of allowed numbers"

# grep gives every number with all the letters and digits glued to its end,
# and what stands before it; sed keeps those of 8 to 16 digits and nothing
# else. What comes after a number is not part of the find: it may be what
# stands before the next one ("2147483647,312345678").
# A JavaScript escape (\n, \x2F, \u002F) ends in a letter or a digit that is
# not one of the text, so a number may follow it directly.
ESCAPE='\\[bfnrtv]|\\x[0-9A-Fa-f]{2}|\\u[0-9A-Fa-f]{4}'

# Looks through the folder it stands in. $1: said after each find.
look() {
  local found numbers number where part own
  found=$(scan -rEnoa \
    -e '[0-9]{17,}' \
    -e "[A-Za-z0-9._%+-]+@$END" \
    -e "[A-Za-z0-9._+-]+$AT$END" \
    -e '[A-Za-z0-9._+-]+ ?(\[[aA][tT]\]|\([aA][tT]\)) ?[A-Za-z0-9-]+ ?(\.|\[[dD][oO][tT]\]|\([dD][oO][tT]\)) ?[A-Za-z]{2,}' \
    -e '[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}' \
    -e '(sk|rk)_live_[0-9A-Za-z]{8,}' \
    -e 'gh[pousr]_[A-Za-z0-9]{30,}' \
    -e 'github_pat_[A-Za-z0-9_]{20,}' \
    -e 'xox[abprs]-[A-Za-z0-9-]{10,}' \
    -e 'eyJ[A-Za-z0-9_-]{5,}' \
    -e '(^|[^0-9A-Za-z.])(\+?1[-. ]{1,3})?(\([0-9]{3}\)[-. ]{0,3}|[0-9]{3}[-. ]{1,3})[0-9]{3}[-. ]{1,3}[0-9]{4}($|[^0-9A-Za-z])' \
    -e '\+[0-9]{1,3}[-. ]{1,3}\(?[0-9]{1,4}\)?([-. ]{1,3}[0-9]{2,4}){2,5}($|[^0-9A-Za-z])' \
    -e '/Users/[A-Za-z0-9._-]+' \
    -e '/home/[A-Za-z0-9._-]+/' \
    -e '(^|[^A-Za-z0-9._/-])/home/[A-Za-z0-9._-]+' \
    --exclude='leaflet.*' --exclude='*.woff2' .) || broken "The search for ids, addresses and keys"
  [ -n "$found" ] && add "$found$1"

  # In our own output: any other long number that nobody listed as made up.
  # The folder itself has every part of it (grep breaks on a missing one); a
  # decoded copy has only what was changed. -H: the file's name, also when
  # there is only one to read.
  own=(page assets index.json index.html iframe.html)
  if [ -n "$1" ]; then
    own=()
    for part in page assets index.json index.html iframe.html; do
      [ -e "$part" ] && own+=("$part")
    done
    [ ${#own[@]} -gt 0 ] || return 0
  fi
  numbers=$(scan -rHEnoa "(^|[^0-9A-Za-z.]|$ESCAPE)[0-9]+[0-9A-Za-z]*" \
    --exclude='leaflet.*' --exclude='*.woff2' "${own[@]}" \
    | sed -nE "s/^(.*:[0-9]+):([^0-9A-Za-z.]|$ESCAPE)?([0-9]{8,16})\$/\\3 \\1/p") || broken "The search for long numbers"
  if [ -n "$numbers" ]; then
    while IFS=' ' read -r number where; do
      # Looked up here, not with `printf | grep -q`: grep stops at its match,
      # and on a busy machine the printf was then cut short, which pipefail
      # made "not listed" for a number that is.
      case $'\n'"$allowed"$'\n' in
        *$'\n'"$number"$'\n'*) ;;
        *) add "$where: $number$1" ;;
      esac
    done <<< "$numbers"
  fi
}

# The folder as it is.
look ''

# And as it reads with percent escapes decoded (%2F is a slash), again and
# again until none is left: an outside link holds its address encoded, and
# there the F of %2F stands right before a member's number. Each round is a
# copy of the files it changed, in a folder of its own (1, 2, ...).
decoded=$(mktemp -d) || broken "Making a folder for the decoded text"
trap 'rm -rf "$decoded"' EXIT
if ! find . -type f ! -name '*.woff2' ! -name 'leaflet.*' -print0 | perl -0ne '
  BEGIN { use File::Path qw(make_path); use File::Basename qw(dirname); $to = shift @ARGV; }
  chomp; $file = $_;
  open(my $in, "<:raw", $file) or die "cannot read $file\n";
  { local $/; $text = <$in>; }
  $text = "" unless defined $text;
  for (my $round = 1; $text =~ s/%([0-9A-Fa-f]{2})/chr(hex($1))/ge; $round++) {
    my $copy = "$to/$round/$file";
    make_path(dirname($copy));
    open(my $out, ">:raw", $copy) or die "cannot write $copy\n";
    print $out $text;
    close($out) or die "cannot write $copy\n";
  }' "$decoded"; then
  broken "Decoding the percent escapes"
fi
for round in "$decoded"/*/; do
  [ -d "$round" ] || continue
  cd "$round" || exit 1
  look ' (in a percent-encoded address)'
done
cd "$OUT_FULL" || exit 1

# Files nothing publishes.
extra=$(find . -type f \( -name '*.br' -o -name '*.gz' -o -name '*.map' \)) || broken "The search for files nothing publishes"
[ -n "$extra" ] && add "$extra (a compressed copy or a source map: not published)"
maps=$(scan -rlI 'sourceMappingURL=' page) || broken "The search for source maps"
[ -n "$maps" ] && add "$maps (names a source map that is not published)"

if [ -n "$problems" ]; then
  echo "::error title=The previews may hold real data::Something in the built previews looks like an id, an email address or a key, or is a file that should not be published. They are public: use made-up data only. A made-up number that has to be long goes in storybook/made-up-numbers.txt."
  printf '%s' "$problems" | cut -c1-200 | head -40
  exit 1
fi
echo "Nothing in $count files looks like real data: no email address, token, key or Discord-sized number anywhere, and no unlisted number of 8 or more digits in the pages, stories and story list."

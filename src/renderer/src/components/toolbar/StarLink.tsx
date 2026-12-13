import { useGitHubStars } from '../../app/useGitHubStars'
import { GitHubIcon } from '../icons'

const REPOSITORY = 'AlexandrosGounis/pdfx'
const REPOSITORY_URL = `https://github.com/${REPOSITORY}`
const GITHUB_ICON_SIZE = 14

export function StarLink(): React.JSX.Element {
  const stars = useGitHubStars(REPOSITORY)
  return (
    <a
      className="btn glass"
      href={REPOSITORY_URL}
      target="_blank"
      rel="noreferrer"
      title="Star pdfx on GitHub"
    >
      <GitHubIcon size={GITHUB_ICON_SIZE} />
      Star
      {stars && <span className="star-count">{stars}</span>}
    </a>
  )
}

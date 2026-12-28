import { Link } from "react-router-dom";
import { pipelines } from "../pipelines";
import { pipelineGroups } from "../pipelines/types";
import { Badge } from "./Badge";
import { InlineCodeText } from "./Dfn";

/** The examples as a reading list: a heading per group, then one line of explanation per example. */
export function ExampleList() {
  return <>
    {pipelineGroups.map((group) => (
      <section aria-labelledby={`group-${group.id}`} className="example-group" key={group.id}>
        <h3 id={`group-${group.id}`}>{group.label}</h3>
        <p>{group.description}</p>
        <ul className="example-list">
          {pipelines.filter((pipeline) => pipeline.group === group.id).map((pipeline) => (
            <li key={pipeline.id}>
              <Link to={`/demo/${pipeline.id}`}>{pipeline.title}</Link>
              <Badge badge={pipeline.badge} />
              <p><InlineCodeText text={pipeline.tagline} /></p>
            </li>
          ))}
        </ul>
      </section>
    ))}
  </>;
}
